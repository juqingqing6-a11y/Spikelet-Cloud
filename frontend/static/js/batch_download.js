/* Prepare once, then let the browser stream the authenticated attachment. */
(function () {
    'use strict';
    let preparing = false;
    const text = (zh, en) => localStorage.getItem('language') === 'en' ? en : zh;
    window.downloadCSV = function (event) {
        if (event) { event.preventDefault(); }
        if (preparing) { return; }
        preparing = true;
        const button = document.getElementById('button1');
        const label = document.getElementById('trait');
        let status = document.getElementById('batchDownloadStatus');
        if (!status) {
            status = document.createElement('div');
            status.id = 'batchDownloadStatus';
            status.setAttribute('role', 'status');
            status.style.cssText = 'font-size:13px;margin-top:6px;letter-spacing:normal;';
            document.getElementById('loadCSV').appendChild(status);
        }
        button.disabled = true;
        label.textContent = text('正在准备 ZIP…', 'Preparing ZIP…');
        status.textContent = text('正在准备下载，请稍候。', 'Preparing your download, please wait.');
        $.ajax({
            url: '/download/', method: 'HEAD', cache: false,
            success: function (_, __, xhr) {
                const token = xhr.getResponseHeader('X-Batch-Download-Token');
                if (!/^[0-9a-f]{64}$/.test(token || '')) {
                    status.textContent = text('下载响应无效，请刷新后重试。', 'Invalid download response. Reload and retry.');
                    return;
                }
                let frame = document.getElementById('batchDownloadFrame');
                if (!frame) {
                    frame = document.createElement('iframe');
                    frame.id = 'batchDownloadFrame';
                    frame.hidden = true;
                    frame.title = 'Batch result download';
                    document.body.appendChild(frame);
                }
                frame.onload = function () {
                    try {
                        const body = frame.contentDocument && frame.contentDocument.body;
                        if (body && body.textContent.trim()) {
                            status.textContent = text('下载未完成，结果可能已更新，请重试。', 'Download did not complete. Results may have changed; retry.');
                        }
                    } catch (_) {}
                };
                frame.src = '/download/?archive=' + encodeURIComponent(token);
                status.textContent = text('下载已开始，请查看浏览器下载列表。', 'Download started. Check your browser downloads.');
            },
            error: function (xhr) {
                status.textContent = xhr.status === 401 ? text('登录已过期，请重新登录。', 'Please sign in again.') :
                    text('ZIP 准备失败，请确认本批处理已完成后重试。', 'Could not prepare ZIP. Check that this batch has finished and retry.');
            },
            complete: function () {
                preparing = false;
                // Analysis may have started while preparation was in flight.
                const analyse = document.getElementById('button2');
                button.disabled = !!(analyse && analyse.disabled);
                label.textContent = text('下载结果（ZIP）', 'Download results (ZIP)');
            }
        });
    };
}());
