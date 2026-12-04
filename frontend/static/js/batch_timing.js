/* Estimated batch timing. Accepted images and actual server completion remain authoritative. */
(function (root) {
    'use strict';
    class BatchTiming {
        constructor(total, secondsPerImage, now) {
            this.total = total;
            this.prior = Math.min(120, Math.max(2, Number(secondsPerImage) || 20));
            this.started = now;
            this.running = null;
            this.imageStarted = now;
            this.completed = 0;
            this.index = 0;
            this.phase = '';
            this.status = 'preparing';
            this.lastUpdate = now;
            this.percent = 0;
            this.finished = null;
        }
        update(data, now) {
            if (this.finished !== null) { return; }
            // Align server times with this browser, including after a reload.
            if (Number.isFinite(data.server_time) && Number.isFinite(data.started_at)) {
                const offset = now - data.server_time * 1000;
                this.started = data.started_at * 1000 + offset;
                if (Number.isFinite(data.running_at)) { this.running = data.running_at * 1000 + offset; }
            }
            this.lastUpdate = now;
            this.status = data.status || this.status;
            if (data.status === 'running' && this.running === null) { this.running = now; }
            const completed = Array.isArray(data.results) ? data.results.length : this.completed;
            if (completed > this.completed) {
                this.completed = Math.min(this.total, completed);
                this.imageStarted = now;
            }
            if (Number(data.index) > this.index) { this.index = Number(data.index); this.imageStarted = now; }
            if (Number.isFinite(data.server_time) && Number.isFinite(data.image_started_at)) {
                this.imageStarted = now - (data.server_time - data.image_started_at) * 1000;
            }
            this.phase = data.phase || this.phase;
            if (data.done) {
                this.finished = Number.isFinite(data.server_time) && Number.isFinite(data.ts) ?
                    now - (data.server_time - data.ts) * 1000 : now;
                if (data.status === 'finished') { this.completed = this.total; this.percent = 100; }
            }
        }
        sample(now) {
            const end = this.finished === null ? now : this.finished;
            const elapsed = Math.max(0, (end - this.started) / 1000);
            const active = this.running === null ? 0 : Math.max(0, (end - this.running) / 1000);
            const observed = this.completed > 0 ? active / this.completed : this.prior;
            const weight = Math.min(1, this.completed / 3);
            const perImage = Math.max(1, observed * weight + this.prior * (1 - weight));
            const stale = this.finished === null && now - this.lastUpdate > 10000;
            const queued = this.status === 'queued' || this.status === 'waiting' || this.status === 'preparing';
            const imageElapsed = Math.max(0, (end - this.imageStarted) / 1000);
            const phase = {detecting: .1, classifying: .4, filtering: .65, analysing: .8}[this.phase] || 0;
            if (this.finished === null && !queued && !stale) {
                const fraction = Math.min(.95, Math.max(phase, .9 * (1 - Math.exp(-imageElapsed / perImage))));
                this.percent = Math.max(this.percent, Math.min(99, 100 * (this.completed + fraction) / this.total));
            }
            const remaining = Math.max(1, (this.total - this.completed) * perImage - Math.min(imageElapsed, perImage * .9));
            return {elapsed, estimatedTotal: elapsed + remaining, remaining, percent: this.percent,
                    completed: this.completed, total: this.total, stale, queued,
                    overdue: !queued && imageElapsed > perImage, status: this.status,
                    done: this.finished !== null, secondsPerImage: this.completed ? active / this.completed : this.prior};
        }
    }
    function clock(seconds) {
        const value = Math.max(0, Math.ceil(seconds));
        const hours = Math.floor(value / 3600);
        return (hours ? hours + ':' : '') + String(Math.floor(value / 60) % 60).padStart(2, '0') + ':' + String(value % 60).padStart(2, '0');
    }
    root.RGPASBatchTiming = {BatchTiming, clock};
}(typeof window === 'undefined' ? globalThis : window));
