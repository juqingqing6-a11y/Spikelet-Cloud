/* Single-image transport. Keep the original IDs/forms; consume server URLs. */
(function () {
    'use strict';
    const get = id => document.getElementById(id);
    const form = get('options-form'), upload = get('form1'), extract = get('birthday');
    if (!form || !upload || !extract) { return; }
    const fileInput = upload.querySelector('input#file.filepath');
    const model = get('model'), countButton = get('btn'), extractButton = extract.querySelector('button[type=submit]');
    const routes = {count: form.dataset.singleCountUrl, extract: extract.dataset.singleExtractUrl};
    const state = {file: null, filename: '', analysis: null, counted: false, extracted: false, pending: null, reading: false};
    const pendingKey = 'rgpas-single-pending-v1', contextKey = 'rgpas-single-context-v1';
    let timer, generation = 0, localURL;
    const english = () => localStorage.getItem('language') === 'en';
    const text = (zh, en) => english() ? en : zh;
    const phases = {queued: ['等待计算资源', 'Waiting for compute'], initializing: ['初始化', 'Initializing'],
        detecting: ['正在计数', 'Counting'], classifying: ['正在分类', 'Classifying'],
        filtering: ['正在筛选', 'Filtering'], traits: ['正在计算表型', 'Calculating traits']};
    const store = (key, value) => { try { if (value) { sessionStorage.setItem(key, JSON.stringify(value)); } else { sessionStorage.removeItem(key); } } catch (_) {} };
    const load = key => { try { return JSON.parse(sessionStorage.getItem(key)); } catch (_) { return null; } };
    function id() {
        const bytes = new Uint8Array(16); crypto.getRandomValues(bytes);
        return Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
    }
    const workbench = get('panicle-workbench');
    let statusMessage = null;
    function renderStatus() {
        for (const step of ['upload', 'count', 'extract']) {
            const node = get(step + '-status');
            node.replaceChildren();
            if (!statusMessage || statusMessage.step !== step) continue;
            node.append(text(statusMessage.zh, statusMessage.en));
            if (statusMessage.retry) {
                const retry = document.createElement('button');
                retry.type = 'button';
                retry.textContent = text('重新查询原任务', 'Check task again');
                retry.addEventListener('click', statusMessage.retry);
                node.append(' ', retry);
            }
        }
    }
    function notice(zh, en = zh, step = state.pending?.kind || 'count', retry = null) {
        statusMessage = {zh, en, step, retry};
        renderStatus();
    }
    function lock() {
        const kind = state.pending?.kind;
        const busy = !!kind || state.reading;
        fileInput.disabled = busy;
        model.disabled = busy || !state.file;
        countButton.disabled = busy || !state.file;
        extractButton.disabled = busy || !state.counted;
        get('button1').disabled = busy || !state.extracted;
        workbench.dataset.current = kind || (state.counted ? 'extract' : state.file ? 'count' : 'upload');
        workbench.classList.toggle('has-count', state.counted);
        get('plate-caption').hidden = !state.counted;
        get('grain-gallery').hidden = !state.extracted;
        get('summary').textContent = kind === 'count' ? text('计数中…', 'Counting…') : text('开始计数', 'Count grains');
        get('sort').textContent = kind === 'extract' ? text('提取中…', 'Extracting…') : text('提取完整粒', 'Extract grains');
        get('upload-title').textContent = state.filename || text('选择稻穗图像', 'Choose a panicle image');
        let uploadTip = text('保留完整穗缘，避免籽粒相互遮挡。', 'Keep the panicle edges in frame and minimise grain overlap.');
        if (state.reading) uploadTip = text('正在读取图像…', 'Reading image…');
        else if (state.filename) uploadTip = state.counted || kind ? '' : !state.file ? text('重新选择图像以再次计数。', 'Choose the image again to recount.') : text('选择检测模型，然后点击「开始计数」。', 'Select a model below and click Count grains.');
        get('upload-tip').textContent = uploadTip;
        get('extract-tip').textContent = kind === 'extract' ? '' : state.extracted
            ? text('提取完成，可查看结果或下载 CSV。', 'Extraction complete. View the results or download the CSV.') : state.counted
            ? text('可从当前标注样本中筛选完整粒。', 'Ready to isolate whole grains from this sample.')
            : text('完成计数后可提取', 'Available after counting');
        if (state.extracted && !get('completey').childElementCount) get('completey').textContent = text('未找到完整籽粒。', 'No whole grains found.');
        renderStatus();
    }
    function clearResults() {
        state.analysis = null; state.counted = false; state.extracted = false;
        statusMessage = null;
        get('result').textContent = ''; get('compeleteSum').textContent = '';
        get('pic').replaceChildren(); get('completey').replaceChildren(); get('trait-plots').replaceChildren();
        store(contextKey, null);
    }
    function safeURL(value) {
        const url = new URL(value, location.origin);
        if (url.origin !== location.origin || !url.pathname.startsWith('/static/')) { throw new Error(text('结果图片地址无效。', 'Invalid result image URL.')); }
        return url.href;
    }
    function showOriginal(url) {
        get('img_upload_show').src = url; get('img_upload_show').alt = state.filename;
        get('img_upload_show').hidden = false;
        upload.querySelector('.panicle-upload-icon').hidden = true;
        upload.querySelector('.panicle-replace').hidden = false;
    }
    function renderCount(data) {
        if (!data.analysis_id || !data.filename || !data.result_url || !/^\d+$/.test(String(data.image_number))) {
            throw new Error(text('计数响应缺少结果。', 'Incomplete count result.'));
        }
        const imageURL = safeURL(data.result_url), originalURL = safeURL(data.original_url);
        state.analysis = data; state.counted = true; state.extracted = false; state.filename = data.filename;
        model.value = data.model;
        get('caption-file').textContent = data.filename;
        get('caption-model').textContent = model.selectedOptions[0]?.textContent || data.model;
        get('result').textContent = String(data.image_number);
        const zoom = document.createElement('button');
        zoom.type = 'button'; zoom.setAttribute('aria-label', '放大检测标注图 / Enlarge detection image');
        const image = document.createElement('img'); image.src = imageURL; image.alt = data.filename;
        zoom.append(image);
        zoom.addEventListener('click', () => {
            get('modalImage').src = image.src; get('modalImage').alt = image.alt;
            get('imageModal').showModal();
        });
        get('pic').replaceChildren(zoom); showOriginal(originalURL);
        store(contextKey, data);
    }
    function renderExtract(data) {
        if (!state.analysis || data.analysis_id !== state.analysis.analysis_id || !Array.isArray(data.complete_urls) || !/^\d+$/.test(String(data.sum))) { throw new Error(text('提取响应与当前图片不一致。', 'Extraction does not match this image.')); }
        const urls = data.complete_urls.map(safeURL);
        state.extracted = true; get('compeleteSum').textContent = String(data.sum);
        const container = get('completey'); container.replaceChildren(); container.style.lineHeight = '1.6'; container.style.marginTop = '10px';
        urls.forEach((url, n) => {
            const image = document.createElement('img'); image.src = url; image.alt = text('完整穗粒 ', 'Whole grain ') + (n + 1);
            image.style.cssText = 'width:auto;height:70px;margin:3px;object-fit:contain';
            image.addEventListener('error', () => { image.alt = text('图片加载失败，请刷新或检查网络', 'Image failed to load. Refresh or check the connection.'); });
            container.append(image);
        });
        loadMeasurements(state.analysis);
    }
    // The export is a numeric table bound to this analysis. Use its named columns and units.
    async function loadMeasurements(analysis) {
        const token = generation;
        const area = get('trait-plots');
        area.replaceChildren();
        try {
            const response = await fetch('/downloadSingle/?analysis_id=' + encodeURIComponent(analysis.analysis_id),
                {credentials: 'same-origin', cache: 'no-store'});
            if (!response.ok || !response.headers.get('content-type')?.includes('text/csv')) return;
            const csv = (await response.text()).trim();
            if (token !== generation || state.analysis !== analysis || !state.extracted) return;
            const [header, ...rows] = csv.split(/\r?\n/);
            const columns = header.split(',');
            const samples = rows.map(row => row.split(','));
            for (const [column, zh, en] of [['Grain length (mm)', '粒长分布', 'Grain length'], ['Grain width (mm)', '粒宽分布', 'Grain width']]) {
                const index = columns.indexOf(column);
                if (index < 0) continue;
                const values = samples.map(row => row[index]?.trim()).filter(Boolean).map(Number)
                    .filter(value => Number.isFinite(value) && value > 0);
                if (values.length) area.append(histogram(values, zh, en));
            }
        } catch {
            // A failed optional chart request leaves the images and original CSV download available.
        }
    }
    function histogram(values, zh, en) {
        const lo = values.reduce((a, b) => Math.min(a, b));
        const hi = values.reduce((a, b) => Math.max(a, b));
        const n = lo === hi ? 1 : Math.min(8, Math.ceil(Math.sqrt(values.length)));
        const bins = Array(n).fill(0);
        const step = (hi - lo) / n;
        for (const value of values) bins[step ? Math.min(n - 1, Math.floor((value - lo) / step)) : 0]++;
        const fig = document.createElement('figure');
        const caption = document.createElement('figcaption'), name = document.createElement('span');
        name.dataset.uiCn = zh; name.dataset.uiEn = en; name.textContent = text(zh, en);
        caption.append(name, ' (mm) · n = ' + values.length);
        const bars = document.createElement('div'); bars.className = 'trait-bars';
        bins.forEach((count, i) => {
            const bar = document.createElement('div'), fill = document.createElement('i');
            const start = +(lo + i * step).toFixed(4), end = +(lo + (i + 1) * step).toFixed(4);
            bar.title = (step ? '[' + start + ', ' + end + (i === n - 1 ? ']' : ')') : String(start)) + ' mm · n = ' + count;
            fill.style.height = (count / Math.max(...bins) * 52) + 'px';
            bar.append(String(count), fill); bars.append(bar);
        });
        const axis = document.createElement('div'); axis.className = 'trait-axis';
        const last = document.createElement('span'); last.textContent = hi + ' mm';
        axis.append(String(lo) + (step ? '' : ' mm')); if (step) axis.append(last);
        fig.append(caption, bars, axis); return fig;
    }
    function finish(data, error) {
        const step = state.pending?.kind || data?.kind || 'count';
        clearTimeout(timer); state.pending = null; store(pendingKey, null); statusMessage = null;
        if (error) {
            notice(error, error, step);
        } else {
            try {
                if (step === 'count') renderCount(data);
                else renderExtract(data);
            } catch (problem) {
                if (step === 'count') clearResults();
                state.extracted = false;
                notice(problem.message, problem.message, step);
            }
        }
        lock();
    }
    async function request(url, options) {
        const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 30000);
        try {
            const response = await fetch(url, {...options, signal: controller.signal, credentials: 'same-origin', cache: 'no-store'});
            let data;
            try { data = await response.json(); } catch (_) { throw new Error(text('代理或服务返回了非JSON响应。', 'The proxy or server returned a non-JSON response.')); }
            if (!response.ok) { const failure = new Error(data.error || data.message || ('HTTP ' + response.status)); failure.status = response.status; throw failure; }
            return data;
        } finally { clearTimeout(timeout); }
    }
    function schedule(pending, token) { clearTimeout(timer); timer = setTimeout(() => poll(pending, token), 1500); }
    function accept(data, pending, token) {
        if (token !== generation || state.pending !== pending) { return; }
        if (data.task_id) { pending.id = data.task_id; store(pendingKey, pending); }
        if (data.done) {
            if (data.status !== 'finished') { finish(null, data.error || text('任务失败，请查看服务器日志。', 'Task failed. Check server logs.')); }
            else finish(data);
            return;
        }
        const phase = phases[data.phase] || ['处理中', 'Processing'];
        const progress = Number.isFinite(data.progress) ? ' ' + data.progress + '%' : '';
        notice(phase[0] + progress, phase[1] + progress);
        schedule(pending, token);
    }
    async function poll(pending, token) {
        if (token !== generation || state.pending !== pending) { return; }
        const url = new URL(routes[pending.kind], location.origin); url.searchParams.set('task_id', pending.id);
        if (pending.analysis_id) { url.searchParams.set('analysis_id', pending.analysis_id); }
        try { const data = await request(url.href); pending.failures = 0; pending.missing = 0; accept(data, pending, token); }
        catch (error) {
            if (token !== generation || state.pending !== pending) { return; }
            if (error.status === 401) { finish(null, error.message); return; }
            if (error.status === 404) {
                pending.missing = (pending.missing || 0) + 1;
                if (pending.missing >= 10) { state.counted = false; state.extracted = false; finish(null, error.message); return; }
            } else { pending.failures = (pending.failures || 0) + 1; }
            if (pending.failures >= 6) { notice('暂时无法读取任务状态。', 'Task status is unavailable.', pending.kind, () => {
                pending.failures = 0; pending.missing = 0; poll(pending, generation);
            }); return; }
            schedule(pending, token);
        }
    }
    async function start(kind, body) {
        const pending = {id: id(), kind, filename: state.filename, model: model.value, analysis_id: state.analysis && state.analysis.analysis_id, context: state.analysis, failures: 0, missing: 0};
        body.append('task_id', pending.id);
        state.pending = pending; const token = ++generation; store(pendingKey, pending); lock();
        notice('正在提交任务…', 'Submitting task…');
        const csrf = form.querySelector('input[name=csrfmiddlewaretoken]');
        try { const data = await request(routes[kind], {method: 'POST', body, headers: csrf ? {'X-CSRFToken': csrf.value} : {}}); accept(data, pending, token); }
        catch (error) {
            if (token !== generation || state.pending !== pending) { return; }
            if (error.status && error.status < 500) { finish(null, error.message); return; }
            // The response may be lost after the server accepted this ID. Never POST again automatically.
            notice('正在重新查询任务…', 'Reconnecting to task…');
            schedule(pending, token);
        }
    }
    form.addEventListener('submit', event => {
        event.preventDefault(); if (state.pending || state.reading) { return; }
        if (!state.file) { notice('请先选择图片。', 'Choose an image first.', 'upload'); return; }
        clearResults(); state.filename = state.file.name;
        const data = new FormData(form); data.set('model', model.value); data.set('file', state.file);
        start('count', data);
    });
    extract.addEventListener('submit', event => {
        event.preventDefault(); if (state.pending || state.reading) { return; }
        if (!state.counted || !state.analysis || model.value !== state.analysis.model) { notice('请先完成当前图片和模型的计数。', 'Count the current image and model first.', 'extract'); return; }
        state.extracted = false; get('trait-plots').replaceChildren(); get('compeleteSum').textContent = '';
        const data = new FormData(extract); data.set('model', state.analysis.model); data.set('file', state.analysis.filename); data.set('analysis_id', state.analysis.analysis_id);
        start('extract', data);
    });
    function restoreFile() { const transfer = new DataTransfer(); if (state.file) { transfer.items.add(state.file); } fileInput.files = transfer.files; }
    function selectFile(event) {
        if (state.pending || state.reading) { restoreFile(); return; }
        const file = event && event.target.files[0]; if (!file) { restoreFile(); return; }
        state.reading = true; lock();
        const url = URL.createObjectURL(file), image = new Image();
        image.onload = () => {
            if (localURL) { URL.revokeObjectURL(localURL); } localURL = url;
            state.file = file; state.filename = file.name; state.reading = false; clearResults();
            model.value = model.options[0].value; showOriginal(url); lock();
        };
        image.onerror = () => { URL.revokeObjectURL(url); state.reading = false; restoreFile(); notice('无法读取图像，请重新选择。', 'Unable to read this image. Choose another file.', 'upload'); lock(); };
        image.src = url;
    }
    model.addEventListener('change', () => { if (state.pending) { return; } clearResults(); lock(); });
    async function downloadCSV(event) {
        if (event) { event.preventDefault(); }
        if (!state.extracted || state.pending) { return; }
        const query = '?analysis_id=' + encodeURIComponent(state.analysis.analysis_id);
        try {
            const metadata = await request('/getLatestDetection/' + query);
            const response = await fetch('/downloadSingle/' + query, {credentials: 'same-origin', cache: 'no-store'});
            if (!response.ok) { throw new Error(text('CSV下载失败，请重新登录或检查服务器日志。', 'CSV download failed. Sign in again or check server logs.')); }
            const blob = await response.blob(), url = URL.createObjectURL(blob), link = document.createElement('a');
            link.href = url; link.download = metadata.pic.replace(/\.[^.]+$/, '') + '_grain_analysis.csv';
            document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (error) { notice(error.message, error.message, 'extract'); }
    }
    window.rgSingleAnalysis = {selectFile, downloadCSV};
    get('trait_div').addEventListener('submit', downloadCSV);
    fileInput.addEventListener('change', selectFile);
    document.addEventListener('click', event => { if (event.target.closest('#chinese,#english')) { setTimeout(lock, 0); } });
    const modal = get('imageModal');
    modal.addEventListener('click', event => { if (event.target !== get('modalImage')) modal.close(); });
    clearResults();
    const pending = load(pendingKey);
    if (pending && routes[pending.kind]) {
        if (pending.context) { renderCount(pending.context); }
        state.filename = pending.filename || state.filename;
        if (pending.model) model.value = pending.model;
        state.pending = pending; lock(); poll(pending, ++generation);
    } else {
        // Completed results are deliberately not restored from unverified browser storage.
        lock();
    }
}());
