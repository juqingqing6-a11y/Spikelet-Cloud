/* Batch controls: server-owned image URLs and recoverable progress updates. */
(function () {
    'use strict';
    const config = window.RGPAS_BATCH;
    let activeTask = null;
    let stream = null;
    let pollTimer = null;
    let lastResultCount = -1;
    let pollFailures = 0;
    let uploadConnectionLost = false;
    let waitingPolls = 0;
    let timing = null;
    let timingTimer = null;
    let timingModel = null;
    let watchdog = null;
    let lastContact = 0;
    let discovering = true;
    let discoveryFailed = false;
    let completionPending = false;
    let recoveryNote = '';
    let pollInFlight = false;
    let knownTask = false;
    let cancelPending = false;
    let cancelRequested = false;
    let cancelNote = '';
    let displayedTask = null;
    let resetPending = false;
    let connectionState = '';
    let submissionRejection = null;
    function validTaskState(data) {
        return data && data.task_id === activeTask && Array.isArray(data.results) &&
            ['queued', 'running', 'finished', 'failed', 'cancelled'].includes(data.status);
    }
    function recheckConnection() {
        uploadConnectionLost = true;
        connectionState = 'rechecking';
        drawTiming();
        startPolling();
    }
    function drawCancel() {
        const live = !!activeTask && timing && timing.finished === null && !completionPending;
        $('#batchCancelButton').prop('hidden', !live)
            .prop('disabled', !live || !knownTask || cancelPending || cancelRequested)
            .text(cancelRequested ? message('正在取消…', 'Cancelling…') :
                cancelPending ? message('正在请求取消…', 'Requesting cancellation…') : message('取消任务', 'Cancel task'));
    }
    function lockControls(locked) {
        $('#button2, #button1, #model, #folder, #file, #set').prop('disabled', locked);
    }
    function notice(text) {
        const target = $('#batchTaskNotice');
        // Avoid announcing an unchanged recovery note every timer tick.
        if (target.text() !== (text || '')) { target.text(text || ''); }
        target.prop('hidden', !text);
    }
    function drawTiming() {
        if (!timing) { return; }
        const value = timing.sample(Date.now());
        const clock = window.RGPASBatchTiming.clock;
        $('#batchElapsedLabel').text(message('已用时间', 'Elapsed'));
        $('#batchTotalLabel').text(message('预计总时间', 'Estimated total'));
        $('#batchElapsed').text(clock(value.elapsed));
        $('#batchEstimatedTotal').text(value.done && value.status === 'finished' ? clock(value.elapsed) : clock(value.estimatedTotal));
        $('#batchTimeFill').css('transform', 'scaleX(' + value.percent / 100 + ')');
        $('#batchTimeDot').css('left', value.percent + '%');
        $('#batchTimeBar').attr({'aria-valuenow': Math.floor(value.percent), 'aria-label': message('批量处理进度', 'Batch analysis progress')});
        const remaining = value.queued ? message('排队或上传时间暂无法估计', 'Upload or queue time is not yet known') :
            value.stale ? message('连接恢复后更新预计时间', 'Estimate will update after reconnection') :
            message('预计剩余 ', 'Estimated remaining ') + clock(value.remaining);
        $('#batchTimeDetail').text(message('已完成 ', 'Completed ') + value.completed + '/' + value.total + ' · ' + Math.floor(value.percent) + '% · ' + remaining);
        $('#batchTimeNote').text(value.overdue ? message('当前图片耗时较长，预计时间正在调整。', 'This image is taking longer; the estimate is adjusting.') :
            message('预计时间会根据实际处理速度调整，以服务器完成状态为准。', 'Estimate adjusts with processing speed; completion is confirmed by the server.'));
        const slow = !value.done && value.overdue ? message('当前图片处理较久，预计时间正在调整，请等待。',
            'This image is taking longer; the estimate is adjusting. Please wait.') : '';
        const cancelling = cancelRequested && !value.done ? (value.queued ?
            message('正在取消排队任务，请等待后台确认。', 'Cancelling the queued task; waiting for confirmation.') :
            message('已请求取消，将在当前图片处理完成后停止。已完成结果会保留。',
                'Cancellation requested. Processing stops after the current image; completed results are kept.')) : '';
        const reconnect = connectionState === 'missing' ?
            message('暂未查到原任务，正在继续核对；请勿重新上传。', 'The task is not yet visible. Continuing to check; please do not resubmit.') :
            connectionState === 'unavailable' ?
            message('暂时无法查询进度，后台可能仍在处理；正在自动重试，请勿重复提交。', 'Progress is temporarily unavailable. Processing may continue; retrying automatically. Please do not resubmit.') :
            connectionState === 'rechecking' ?
            message('结果连接中断，正在核对后台任务状态；请勿重复提交。', 'The result connection was interrupted. Checking the server task; please do not resubmit.') : '';
        notice(reconnect || (value.stale ? message('暂未收到进度，正在重新查询；后台任务可能仍在处理，请勿重复提交。',
            'Reconnecting to progress; the task may still be running. Please do not resubmit.') :
            cancelNote || cancelling || [recoveryNote, slow].filter(Boolean).join(' ')));
        drawCancel();
    }

    function english() { return localStorage.getItem('language') === 'en'; }
    function message(zh, en) { return english() ? en : zh; }
    function closeProgress() {
        if (stream) { stream.close(); stream = null; }
        if (pollTimer !== null) { clearTimeout(pollTimer); pollTimer = null; }
        if (watchdog !== null) { clearInterval(watchdog); watchdog = null; }
        pollInFlight = false;
    }
    function finish(status, downloadReady) {
        closeProgress();
        if (timing) {
            timing.update({status: status || 'interrupted', done: true}, Date.now());
            drawTiming();
            const value = timing.sample(Date.now());
            const label = status === 'finished' ? message('批量处理完成，用时 ', 'Batch completed in ') : message('本次等待用时 ', 'Time spent waiting ');
            $('#batchTimingSummary').prop('hidden', false).text(label + window.RGPASBatchTiming.clock(value.elapsed));
            if (status === 'cancelled') {
                $('#batchTimingSummary').text(message('任务已取消，已完成 ', 'Task cancelled. Completed ') +
                    value.completed + '/' + value.total + message(' 张，用时 ', ' images in ') +
                    window.RGPASBatchTiming.clock(value.elapsed) +
                    (downloadReady ? message('；可下载已完成结果。', '. Completed results are available to download.') :
                        value.completed === 0 ? message('；本次没有完成的结果。', '. No images were completed.') : ''));
                $('#batchTimingSummary').attr('tabindex', '-1').trigger('focus');
            }
            if (status === 'finished' && timing.running !== null) {
                try { localStorage.setItem('rgpas.batch.seconds.' + timingModel, String(value.secondsPerImage)); } catch (_) {}
            }
        }
        if (timingTimer !== null) { clearInterval(timingTimer); timingTimer = null; }
        activeTask = null;
        drawCancel();
        $('#progressContainer').css('display', 'none');
        lockControls(false);
        if (downloadReady !== true) { $('#button1').prop('disabled', true); }
    }
    function renderRows(data) {
        if (Array.isArray(data.results) && data.results.length !== lastResultCount) {
            lastResultCount = data.results.length;
            window.updateResults(data);
        }
    }
    function applyProgress(data, downloadBound) {
        if (!activeTask || !validTaskState(data)) { return; }
        const terminal = ['finished', 'failed', 'cancelled'].includes(data.status);
        if (data.done && !terminal) { return; }
        data = Object.assign({}, data, {done: terminal});
        lastContact = Date.now();
        displayedTask = data.task_id;
        connectionState = ''; submissionRejection = null;
        if (typeof data.cancel_requested === 'boolean') {
            cancelRequested = data.cancel_requested;
            if (cancelRequested) { cancelNote = ''; }
        }
        if (data.task_id && (data.status === 'running' || data.status === 'queued')) { knownTask = true; }
        if (timing) { timing.update(data, Date.now()); drawTiming(); }
        renderRows(data);
        if (data.status === 'queued') {
            $('#currentImageName').text(message('任务排队中…', 'Waiting for the server…'));
        } else if (data.current_file) {
            const count = data.index && data.total ? '(' + data.index + '/' + data.total + ')' : '';
            $('#currentImageName').text(message('正在处理', 'Processing') + count + ': ' + data.current_file);
        }
        if (data.done) {
            if (completionPending) { return; }
            completionPending = true;
            const failed = data.status === 'failed';
            const cancelled = data.status === 'cancelled';
            closeProgress();
            const task = activeTask;
            function complete(ready) {
                if (activeTask !== task) { return; }
                finish(failed ? 'failed' : cancelled ? 'cancelled' : 'finished', ready);
                if (!ready && !(cancelled && timing.completed === 0)) {
                    $('#batchTimingSummary').text(message('本次处理已结束，下载暂不可用；请刷新页面确认当前批次。',
                        'Processing ended. Downloads are unavailable; reload to check the current batch.'));
                }
                if (failed) { alert(data.error || message('处理失败。', 'Processing failed.')); }
            }
            if (downloadBound) { complete(data.download_ready !== false); }
            else {
                // Restore ZIP/CSV session metadata even if the original POST was disconnected.
                $.ajax({url: config.statusUrl, type: 'GET', dataType: 'json', cache: false,
                    data: {task_id: task}, timeout: 10000,
                    success: function (state) { complete(state.task_id === task && state.done && state.download_ready !== false); },
                    error: function () { complete(false); }});
            }
        }
    }
    function startPolling() {
        if (!activeTask || pollTimer !== null || pollInFlight) { return; }
        if (stream) { stream.close(); stream = null; }
        const task = activeTask;
        pollTimer = setTimeout(function poll() {
            pollTimer = null;
            if (activeTask !== task) { return; }
            pollInFlight = true;
            $.ajax({
                url: config.statusUrl, type: 'GET', dataType: 'json',
                data: {task_id: task}, cache: false, timeout: 10000,
                success: function (data) {
                    if (activeTask !== task) { return; }
                    if (validTaskState(data) && !(data.done && ['queued', 'running'].includes(data.status))) {
                        pollFailures = 0; waitingPolls = 0;
                        applyProgress(data, true);
                    } else if (data && data.status === 'waiting' && !data.task_id) {
                        pollFailures = 0;
                        waitingPolls += 1;
                        if (!knownTask && submissionRejection) {
                            const reason = submissionRejection;
                            finish('rejected', false);
                            $('#batchTimingSummary').prop('hidden', false).text(message('提交未成功：', 'Submission was not accepted: ') + reason);
                            submissionRejection = null;
                            return;
                        }
                        // Missing/unknown progress is not proof of processing failure.
                        connectionState = 'missing';
                        drawTiming();
                    } else {
                        pollFailures += 1; connectionState = 'unavailable'; drawTiming();
                    }
                },
                error: function (xhr) {
                    if (activeTask !== task) { return; }
                    if (xhr.status === 401) {
                        finish('interrupted', false);
                        lockControls(true);
                        $('#batchTimingSummary').prop('hidden', false).text(message('登录已过期，暂时无法确认任务状态；后台可能仍在运行。请重新登录后核对。',
                            'Sign-in expired. Task status cannot be confirmed; processing may continue. Sign in again to check.'));
                    } else {
                        // Keep the task and completed rows; retry with a capped backoff.
                        pollFailures += 1; connectionState = 'unavailable'; drawTiming();
                    }
                },
                complete: function () {
                    if (activeTask === task) { pollInFlight = false; startPolling(); }
                }
            });
        }, Math.max(2000, Math.min(15000, 2000 * Math.pow(2, Math.min(pollFailures, 3))), waitingPolls >= 15 ? 10000 : 0));
    }
    function openProgress(task) {
        lastContact = Date.now();
        watchdog = setInterval(function () {
            if (activeTask === task && Date.now() - lastContact > 10000) { startPolling(); }
        }, 3000);
        if (typeof EventSource === 'undefined') { startPolling(); return; }
        stream = new EventSource(config.progressUrl + '?task_id=' + encodeURIComponent(task));
        stream.onmessage = function (event) {
            try {
                const data = JSON.parse(event.data);
                if (validTaskState(data)) { applyProgress(data); }
                else { startPolling(); }
            }
            catch (_) { startPolling(); }
        };
        stream.onerror = function () {
            $('#currentImageName').text(message('进度连接中断，正在等待处理结果…', 'Progress connection interrupted; waiting for results…'));
            startPolling();
        };
    }
    function attachTask(data, conflict, downloadBound) {
        closeProgress();
        if (timingTimer !== null) { clearInterval(timingTimer); timingTimer = null; }
        activeTask = data.task_id;
        displayedTask = data.task_id;
        timingModel = data.model;
        lastResultCount = -1;
        uploadConnectionLost = false; completionPending = false;
        connectionState = ''; submissionRejection = null;
        cancelPending = false; cancelRequested = !!data.cancel_requested; cancelNote = '';
        knownTask = true;
        pollFailures = 0; waitingPolls = 0;
        timing = new window.RGPASBatchTiming.BatchTiming(data.total, 20, Date.now());
        if (data.model) { $('select[name=YOLO]').val(data.model); }
        recoveryNote = conflict ? message('已接回原批次；刚才选择的新图片未提交。刷新不会取消后台任务。',
            'Reconnected to the original batch. The new selection was not submitted. Reloading does not cancel processing.') :
            message('已恢复原批次进度；刷新不会取消后台任务。',
                'Restored the original batch. Reloading does not cancel processing.');
        $('#batchTimingSummary').prop('hidden', true);
        $('#progressContainer').css('display', 'flex');
        lockControls(true);
        applyProgress(data, downloadBound);
        if (activeTask && !completionPending) {
            timingTimer = setInterval(drawTiming, 1000);
            openProgress(activeTask);
        }
    }
    function discoverTask() {
        discovering = true;
        lockControls(true);
        $('#batchTimingSummary').prop('hidden', false).text(message('正在检查已有批量任务…', 'Checking for an existing batch…'));
        $.ajax({url: config.statusUrl, type: 'GET', dataType: 'json', cache: false, timeout: 10000,
            success: function (data) {
                discovering = false; discoveryFailed = false;
                $('#batchTimingSummary').prop('hidden', true);
                if (data.task_id && data.total) { attachTask(data, false, true); }
                else { lockControls(false); $('#button1').prop('disabled', true); }
            },
            error: function (xhr) {
                discovering = false; discoveryFailed = true;
                $('#button2').prop('disabled', false);
                $('#batchTimingSummary').prop('hidden', false).text(xhr.status === 401 ?
                    message('登录已过期，请重新登录。', 'Please sign in again.') :
                    message('暂时无法确认后台任务。点击批量处理可重新查询，请勿重复上传。',
                        'Unable to check the server task. Click Batch analysis to retry the check.'));
            }});
    }
    window.getImage = function (event) {
        if (event) { event.preventDefault(); event.stopPropagation(); }
        if (activeTask || discovering || resetPending) { return false; }
        if (discoveryFailed) { discoverTask(); return false; }
        const folder = document.getElementById('folder');
        const input = document.getElementById('file');
        const selected = input && input.files && input.files.length ? input.files : (folder && folder.files);
        const files = Array.from(selected || []).filter(function (file) {
            return /\.(jpe?g|png|bmp|tiff?|webp)$/i.test(file.name);
        });
        if (!files.length) {
            alert(message('请选择包含图片的文件夹。', 'Please select a folder containing images.'));
            return false;
        }
        const csrf = document.querySelector('[name=csrfmiddlewaretoken]');
        if (!csrf) {
            alert(message('页面已失效，请刷新后重试。', 'Please reload the page and try again.'));
            return false;
        }
        activeTask = window.crypto && window.crypto.randomUUID ?
            window.crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2);
        lastResultCount = -1;
        recoveryNote = ''; completionPending = false;
        connectionState = ''; submissionRejection = null;
        cancelPending = false; cancelRequested = false; cancelNote = '';
        knownTask = false;
        pollFailures = 0; waitingPolls = 0; uploadConnectionLost = false;
        timingModel = $('select[name=YOLO]').val();
        let prior = 20;
        try { prior = Number(localStorage.getItem('rgpas.batch.seconds.' + timingModel)) || 20; } catch (_) {}
        timing = new window.RGPASBatchTiming.BatchTiming(files.length, prior, Date.now());
        $('#batchTimingSummary').prop('hidden', true);
        drawTiming();
        timingTimer = setInterval(drawTiming, 1000);
        window.updateResults({results: []});
        lockControls(true);
        $('#progressContainer').css('display', 'flex');
        $('#currentImageName').text(message('准备处理: ', 'Preparing: ') + files[0].name);
        const task = activeTask;
        const formData = new FormData();
        formData.append('task_id', task);
        formData.append('model', $('select[name=YOLO]').val());
        files.forEach(function (file) { formData.append('file', file); });
        openProgress(task);
        $.ajax({
            url: config.analyseUrl, type: 'POST', data: formData,
            processData: false, contentType: false, dataType: 'json',
            headers: {'X-CSRFToken': csrf.value},
            success: function (data) {
                if (activeTask !== task || completionPending) { return; }
                if (validTaskState(data)) { applyProgress(data); }
                else { recheckConnection(); }
            },
            error: function (xhr) {
                if (activeTask !== task || completionPending) { return; }
                let data = xhr.responseJSON;
                if (!data) {
                    try { data = JSON.parse(xhr.responseText); } catch (_) {}
                }
                if (xhr.status === 409 && data && data.active_task && data.active_task.task_id) {
                    attachTask(data.active_task, true, false);
                    return;
                }
                if (validTaskState(data)) {
                    applyProgress(data);
                    return;
                }
                if (!knownTask && data && typeof data.error === 'string' && !data.task_id &&
                        [400, 403, 404, 405, 409, 413, 415, 422].includes(xhr.status)) {
                    submissionRejection = data.error;
                }
                // Network errors, gateway HTML, timeouts and parser errors must
                // be reconciled with the task endpoint, never treated as job failure.
                recheckConnection();
            }
        });
        return false;
    };
    $('#summer').on('submit', function (event) {
        event.preventDefault();
        window.getImage(event);
    });
    function clearBatchPage() {
        closeProgress();
        if (timingTimer !== null) { clearInterval(timingTimer); timingTimer = null; }
        activeTask = null; displayedTask = null; timing = null; lastResultCount = -1;
        cancelPending = false; cancelRequested = false; cancelNote = ''; recoveryNote = '';
        connectionState = ''; submissionRejection = null;
        completionPending = false; knownTask = false; discoveryFailed = false;
        $('#file, #folder').val('');
        $('#upload-directory, #upload-count').text('').hide();
        $('#batchDownloadStatus, #batchTaskNotice, #currentImageName, #batchTimeDetail').text('');
        $('#batchCancelButton').prop('hidden', true);
        $('#progressContainer').hide();
        window.updateResults({results: []});
        lockControls(false);
        $('#button1').prop('disabled', true);
        $('#batchTimingSummary').prop('hidden', false).text(message('已重置，请重新选择图片开始新批次。',
            'Reset complete. Select images to start a new batch.'));
    }
    $('#set').on('click', function (event) {
        event.preventDefault(); event.stopPropagation();
        if (activeTask || discovering || resetPending) { return; }
        if (!displayedTask) { clearBatchPage(); return; }
        const csrf = document.querySelector('[name=csrfmiddlewaretoken]');
        if (!csrf) { return; }
        const task = displayedTask;
        resetPending = true; lockControls(true);
        $.ajax({url: config.resetUrl, type: 'POST', dataType: 'json', data: {task_id: task}, timeout: 10000,
            headers: {'X-CSRFToken': csrf.value},
            success: function (data) {
                resetPending = false;
                if (data.status === 'reset' && data.task_id === task) { clearBatchPage(); }
                else { lockControls(false); alert(message('重置响应无效，请刷新页面核对。', 'Invalid reset response. Reload to check.')); }
            },
            error: function (xhr) {
                resetPending = false; lockControls(false);
                const data = xhr.responseJSON;
                if (xhr.status === 409 && data && data.active_task) { attachTask(data.active_task, false, false); return; }
                $('#batchTimingSummary').prop('hidden', false).text(message('重置未确认，原结果已保留。请稍后重试。',
                    'Reset was not confirmed. Previous results are kept; retry shortly.'));
            }});
    });
    $('#batchCancelButton').on('click', function (event) {
        event.preventDefault();
        if (!activeTask || !knownTask || cancelPending || cancelRequested || completionPending) { return; }
        const csrf = document.querySelector('[name=csrfmiddlewaretoken]');
        if (!csrf) { return; }
        const task = activeTask;
        cancelPending = true; cancelNote = '';
        drawCancel();
        $.ajax({url: config.cancelUrl, type: 'POST', dataType: 'json', data: {task_id: task}, timeout: 10000,
            headers: {'X-CSRFToken': csrf.value},
            success: function (data) {
                if (activeTask !== task) { return; }
                cancelPending = false;
                applyProgress(data);
            },
            error: function (xhr) {
                if (activeTask !== task) { return; }
                cancelPending = false;
                cancelNote = xhr.status === 401 ? message('登录已过期，取消尚未确认。请重新登录。',
                    'Sign-in expired; cancellation is not confirmed. Please sign in again.') :
                    message('取消请求未确认，后台可能仍在处理。正在查询进度，可稍后重试取消。',
                        'Cancellation is not confirmed; processing may continue. Checking progress; you can retry.');
                drawTiming();
                startPolling();
            }});
    });
    discoverTask();
}());
