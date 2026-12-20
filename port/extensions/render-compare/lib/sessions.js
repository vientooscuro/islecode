'use strict';
// What a Render Compare panel shows and computes: a pair of pictures, a pair of videos or two folders. A session
// keeps what it has computed, so a page made again after the panel was hidden gets it without new work, and stops
// its work on `pause` (the panel hidden or closed), going on from where it stopped at the next `resume`.
const path = require('node:path');
const { alignFrames } = require('./align');
const { matchFolders } = require('./pairs');
const { summaryMarkdown } = require('./report');
const { verdict, summarizeFrames } = require('../webview/core');

/** The longest side of the preview of a picture; above it the page asks for regions at the zoom it shows. */
const PREVIEW_SIDE = 2048;
/** Video frames are sent whole up to this side (4K and less), so zooming in a frame asks for nothing. */
const FRAME_SIDE = 4096;
const FLUSH_MS = 100;

const isCancelled = error => Boolean(error?.cancelled) || error?.name === 'AbortError';

function describeImage(file, info) {
	return { name: path.basename(file), path: file, width: info.width, height: info.height, format: info.format, colorSpace: info.colorSpace, bitsPerComponent: info.bitsPerComponent, alpha: info.alpha };
}

function describeVideo(file, info) {
	const { times, ...rest } = info;
	return { name: path.basename(file), path: file, ...rest };
}

/** Work of one session that a pause stops: an AbortController per run. */
class Session {
	constructor({ helper, thresholds }) {
		this.getHelper = helper;
		this.thresholds = thresholds;
		this.controller = new AbortController();
		this.post = () => {};
		this.running = false;
		this.requests = new Map();
	}

	/** The page is there: send it the state, then go on with the work. */
	async resume(post) {
		this.controller.abort();
		this.controller = new AbortController();
		this.post = post;
		const { signal } = this.controller;
		try {
			await this.run(signal);
		} catch (error) {
			if (!isCancelled(error) && !signal.aborted) this.post({ type: 'error', text: error.message ?? String(error) });
		} finally {
			if (!signal.aborted) this.post({ type: 'status', text: '', busy: false });
		}
	}

	pause() {
		this.controller.abort();
		for (const controller of this.requests.values()) controller.abort();
		this.requests.clear();
		this.post = () => {};
	}

	/** A request that replaces the previous one of the same `kind` (a region, a probe, a frame): latest wins. */
	latest(kind) {
		this.requests.get(kind)?.abort();
		const controller = new AbortController();
		this.requests.set(kind, controller);
		const parent = this.controller.signal;
		if (parent.aborted) controller.abort();
		else parent.addEventListener('abort', () => controller.abort(), { once: true });
		return controller.signal;
	}

	async message() {}
	thresholdsChanged() {}
	dispose() {
		this.pause();
	}
}

/** Two pictures: decoded once into the helper, previews sent, metrics computed, regions and probes on demand. */
class PairSession extends Session {
	constructor({ a, b, ...options }) {
		super(options);
		this.a = a;
		this.b = b;
		this.opened = undefined;
		this.metrics = undefined;
		this.metricsThreshold = undefined;
	}

	async run(signal) {
		this.post({ type: 'init', view: 'pair', labels: { a: path.basename(this.a), b: path.basename(this.b) } });
		const helper = await this.getHelper();
		if (!this.opened) {
			this.post({ type: 'status', text: 'Decoding…', busy: true });
			const opened = await helper.request('openPair', { a: this.a, b: this.b }, { signal });
			const longest = Math.max(opened.a.width, opened.a.height, opened.b.width, opened.b.height);
			const scale = Math.min(1, PREVIEW_SIDE / longest);
			try {
				const [previewA, previewB] = await Promise.all([
					helper.request('preview', { doc: opened.a.doc, scale }, { signal }),
					helper.request('preview', { doc: opened.b.doc, scale }, { signal }),
				]);
				this.opened = { docs: [opened.a.doc, opened.b.doc], message: { type: 'pair', a: describeImage(this.a, opened.a), b: describeImage(this.b, opened.b), notes: opened.notes ?? [], preview: { scale, a: previewA, b: previewB } } };
			} catch (error) {
				void helper.request('close', { docs: [opened.a.doc, opened.b.doc] }).catch(() => {});
				throw error;
			}
		}
		this.post({ ...this.opened.message, pixelThreshold: this.thresholds().pixelThreshold });
		const thresholds = this.thresholds();
		if (!this.metrics || this.metricsThreshold !== thresholds.pixelThreshold) {
			this.post({ type: 'status', text: 'Measuring…', busy: true });
			const [a, b] = this.opened.docs;
			this.metrics = await helper.request('metrics', { a, b, threshold: thresholds.pixelThreshold }, { signal });
			this.metricsThreshold = thresholds.pixelThreshold;
		}
		this.post({ type: 'metrics', result: this.metrics, verdict: verdict(this.metrics, thresholds) });
	}

	docs() {
		return this.opened?.docs;
	}

	async message(message) {
		const docs = this.docs();
		if (!docs) return;
		const helper = await this.getHelper();
		if (message.type === 'region') {
			const signal = this.latest('region');
			const { x, y, w, h, level } = message;
			try {
				const [a, b] = await Promise.all(docs.map(doc => helper.request('region', { doc, x, y, w, h, level }, { signal })));
				this.post({ type: 'region', seq: message.seq, a, b });
			} catch (error) {
				if (!isCancelled(error)) this.post({ type: 'error', text: error.message });
			}
		} else if (message.type === 'probe') {
			const signal = this.latest('probe');
			try {
				const probe = await helper.request('probe', { docs, x: message.x, y: message.y }, { signal });
				this.post({ type: 'probe', x: probe.x, y: probe.y, a: probe.values?.[0] ?? null, b: probe.values?.[1] ?? null });
			} catch (error) {
				if (!isCancelled(error)) this.post({ type: 'error', text: error.message });
			}
		}
	}

	thresholdsChanged() {
		if (this.metrics) this.post({ type: 'metrics', result: this.metrics, verdict: verdict(this.metrics, this.thresholds()) });
	}

	dispose() {
		super.dispose();
		const docs = this.docs();
		if (docs) void this.getHelper().then(helper => helper.request('close', { docs })).catch(() => {});
	}
}

/** Two videos: aligned by time, a frame pair on demand, per-frame metrics streamed. */
class VideoSession extends PairSession {
	constructor(options) {
		super(options);
		this.infos = undefined;
		this.alignment = undefined;
		this.frames = [];
		this.summary = undefined;
		this.frameDocs = undefined;
		this.pending = [];
		this.flushTimer = undefined;
	}

	docs() {
		return this.frameDocs;
	}

	contiguous() {
		let count = 0;
		while (count < this.frames.length && this.frames[count]) count++;
		return count;
	}

	async run(signal) {
		this.post({ type: 'init', view: 'video', labels: { a: path.basename(this.a), b: path.basename(this.b) } });
		const helper = await this.getHelper();
		if (!this.infos) {
			this.post({ type: 'status', text: 'Reading the videos…', busy: true });
			const [a, b] = await Promise.all([helper.request('videoInfo', { path: this.a }, { signal }), helper.request('videoInfo', { path: this.b }, { signal })]);
			this.infos = { a, b };
			this.alignment = alignFrames(a.times, b.times);
		}
		const { a, b } = this.infos;
		const pairs = this.alignment.pairs;
		const thresholds = this.thresholds();
		this.post({
			type: 'video', a: describeVideo(this.a, a), b: describeVideo(this.b, b),
			times: pairs.map(([ia, ib]) => [a.times[ia] - a.times[0], b.times[ib] - b.times[0]]),
			notes: this.alignment.notes, pixelThreshold: thresholds.pixelThreshold,
		});
		if (this.metricsThreshold !== undefined && this.metricsThreshold !== thresholds.pixelThreshold) {
			this.frames = [];
			this.summary = undefined;
		}
		const done = this.contiguous();
		if (done) this.post({ type: 'frameMetrics', frames: this.frames.slice(0, done), reset: true });
		if (done < pairs.length && !this.summary) {
			this.post({ type: 'status', text: 'Measuring frames…', busy: true });
			this.metricsThreshold = thresholds.pixelThreshold;
			const result = await helper.request('videoMetrics', { a: this.a, b: this.b, pairs, start: done, threshold: thresholds.pixelThreshold }, {
				signal,
				onProgress: frame => {
					this.frames[frame.frame] = frame;
					this.pending.push(frame);
					this.flushTimer ??= setTimeout(() => this.flush(), FLUSH_MS);
				},
			});
			this.flush();
			if (result.sizeMismatch) {
				this.summary = { result, verdict: verdict(result, thresholds) };
			}
		}
		if (!this.summary) {
			const summary = summarizeFrames(this.frames);
			this.summary = { result: summary, verdict: verdict(summary, thresholds) };
		}
		this.post({ type: 'videoSummary', ...this.summary });
	}

	flush() {
		clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		if (this.pending.length) this.post({ type: 'frameMetrics', frames: this.pending.splice(0) });
	}

	pause() {
		clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		this.pending = [];
		super.pause();
	}

	async message(message) {
		if (message.type !== 'frame') return super.message(message);
		const pair = this.alignment?.pairs[message.index];
		if (!pair) return;
		const helper = await this.getHelper();
		const signal = this.latest('frame');
		const { a, b } = this.infos;
		const scale = Math.min(1, FRAME_SIDE / Math.max(a.width, a.height, b.width, b.height, 1));
		try {
			const [frameA, frameB] = await Promise.all([
				helper.request('frame', { path: this.a, index: pair[0], scale }, { signal }),
				helper.request('frame', { path: this.b, index: pair[1], scale }, { signal }),
			]);
			const old = this.frameDocs;
			this.frameDocs = [frameA.doc, frameB.doc];
			if (old) void helper.request('close', { docs: old }).catch(() => {});
			this.post({ type: 'frame', index: message.index, scale, a: frameA, b: frameB });
		} catch (error) {
			if (!isCancelled(error)) this.post({ type: 'error', text: error.message });
		}
	}

	thresholdsChanged() {
		if (this.summary) {
			this.summary = { result: this.summary.result, verdict: verdict(this.summary.result, this.thresholds()) };
			this.post({ type: 'videoSummary', ...this.summary });
		}
	}
}

/** Two folders: their pairs measured one after the other, in a table. */
class FolderSession extends Session {
	constructor({ a, b, openPair, save, ...options }) {
		super(options);
		this.a = a;
		this.b = b;
		this.openPair = openPair;
		this.save = save;
		this.match = undefined;
		this.rows = undefined;
		this.threshold = undefined;
	}

	async run(signal) {
		this.post({ type: 'init', view: 'folder', labels: { a: this.a, b: this.b } });
		if (!this.match) {
			this.post({ type: 'status', text: 'Matching files…', busy: true });
			this.match = await matchFolders(this.a, this.b, { signal });
			this.rows = this.match.pairs.map(pair => ({ ...pair, result: undefined, verdict: undefined }));
		}
		const thresholds = this.thresholds();
		if (this.threshold !== undefined && this.threshold !== thresholds.pixelThreshold) {
			for (const row of this.rows) row.result = row.verdict = undefined;
		}
		this.threshold = thresholds.pixelThreshold;
		for (const row of this.rows) if (row.result) row.verdict = verdict(row.result, thresholds);
		this.post({ type: 'folder', labelA: this.a, labelB: this.b, rows: this.rows.map(row => this.rowMessage(row)), onlyA: this.match.onlyA, onlyB: this.match.onlyB, thresholds });
		const todo = this.rows.filter(row => !row.result);
		if (!todo.length) return;
		const helper = await this.getHelper();
		for (const row of todo) {
			if (signal.aborted) return;
			const done = this.rows.length - this.rows.filter(item => !item.result).length;
			this.post({ type: 'status', text: `Measuring ${done + 1} of ${this.rows.length}: ${row.name}`, busy: true });
			try {
				row.result = row.kind === 'video' ? await this.measureVideo(helper, row, signal) : await this.measureImage(helper, row, signal);
			} catch (error) {
				if (isCancelled(error) || signal.aborted) return;
				row.result = { error: error.message ?? String(error) };
			}
			row.verdict = verdict(row.result, this.thresholds());
			this.post({ type: 'pairResult', ...this.rowMessage(row) });
		}
	}

	rowMessage(row) {
		return { index: row.index, name: row.name, kind: row.kind, a: row.a, b: row.b, by: row.by, result: row.result, verdict: row.verdict };
	}

	async measureImage(helper, row, signal) {
		const result = await helper.request('compareFiles', { a: path.join(this.a, row.a), b: path.join(this.b, row.b), threshold: this.threshold }, { signal });
		const { a, b, ...rest } = result;
		return rest.sizeMismatch ? rest : { ...rest, notes: result.notes ?? [] };
	}

	async measureVideo(helper, row, signal) {
		const a = path.join(this.a, row.a), b = path.join(this.b, row.b);
		const [infoA, infoB] = await Promise.all([helper.request('videoInfo', { path: a }, { signal }), helper.request('videoInfo', { path: b }, { signal })]);
		const alignment = alignFrames(infoA.times, infoB.times);
		const frames = [];
		const result = await helper.request('videoMetrics', { a, b, pairs: alignment.pairs, start: 0, threshold: this.threshold }, { signal, onProgress: frame => void (frames[frame.frame] = frame) });
		if (result.sizeMismatch) return result;
		return { ...summarizeFrames(frames, 5), notes: alignment.notes };
	}

	async message(message) {
		if (message.type === 'openPair') {
			const row = this.rows?.[message.index];
			if (row) await this.openPair(path.join(this.a, row.a), path.join(this.b, row.b));
		} else if (message.type === 'export' && this.rows) {
			await this.save(summaryMarkdown({ labelA: this.a, labelB: this.b, rows: this.rows, onlyA: this.match.onlyA, onlyB: this.match.onlyB, thresholds: this.thresholds() }));
		}
	}

	thresholdsChanged() {
		if (!this.rows) return;
		const thresholds = this.thresholds();
		if (thresholds.pixelThreshold !== this.threshold) return;
		for (const row of this.rows) {
			if (!row.result) continue;
			row.verdict = verdict(row.result, thresholds);
			this.post({ type: 'pairResult', ...this.rowMessage(row) });
		}
	}
}

module.exports = { PairSession, VideoSession, FolderSession, PREVIEW_SIDE, FRAME_SIDE, isCancelled };
