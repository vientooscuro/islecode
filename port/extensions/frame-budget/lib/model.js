'use strict';
// The frames of one window in the extension host: a ring of the last `capacity` frames, a sorted series per stage and
// for the frame time, updated as a frame comes in and as the oldest leaves, and messages to the page at most every
// `intervalMs` while it shows and runs. Taking a sample is a push into the frame assembler and nothing else.
const { FrameAssembler } = require('./frames');
const { SortedSeries, verdict } = require('./stats');

const TOTAL = '\u0000total';

class FrameBudgetModel {
	constructor({ capacity = 300, budgetMs = 33.3, totalStage = '', post = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, intervalMs = 100, idleMs = 300 } = {}) {
		this.capacity = capacity;
		this.budgetMs = budgetMs;
		this.totalStage = totalStage;
		this.post = post;
		this.now = now;
		this.setTimer = setTimer;
		this.clearTimer = clearTimer;
		this.intervalMs = intervalMs;
		this.visible = false;
		this.paused = false;
		this.source = undefined;
		this.running = undefined;
		this.comparison = undefined;
		this.timer = undefined;
		this.flushTimer = undefined;
		this.assembler = new FrameAssembler(frame => this.commit(frame), { idleMs });
		this.reset();
	}

	reset() {
		this.ring = new Array(this.capacity);
		this.head = 0;
		this.size = 0;
		this.seq = 0;
		this.series = new Map();
		this.order = [];
		this.series.set(TOTAL, new SortedSeries(this.capacity));
		this.over = 0;
		this.sessionFrames = 0;
		this.sessionOver = 0;
		this.samples = 0;
		this.pending = [];
		this.assembler.clear();
	}

	/** Samples of one line or interval ([{ stage, ms, frame? }]) at time `t` (ms; null when unknown, now when left out). */
	add(samples, t = this.now()) {
		if (this.paused || !samples.length) return;
		this.samples += samples.length;
		this.assembler.add(samples, t, this.now());
		this.scheduleFlush();
	}

	scheduleFlush() {
		if (!this.assembler.pending || this.flushTimer !== undefined) return;
		this.flushTimer = this.setTimer(() => {
			this.flushTimer = undefined;
			this.assembler.flush(this.now());
			this.scheduleFlush();
		}, this.assembler.idleMs);
	}

	/** Completes every open frame (the end of an import or of a stream). */
	flush() {
		this.assembler.flush();
	}

	commit({ id, t, stages }) {
		const parts = [];
		let sum = 0;
		let total;
		for (const [stage, ms] of stages) {
			if (stage === this.totalStage) {
				total = ms;
				continue;
			}
			parts.push([stage, ms]);
			sum += ms;
		}
		if (!parts.length && total === undefined) return;
		const frame = { seq: ++this.seq, id, t, parts, total: total ?? sum, stage: total !== undefined ? this.totalStage : undefined };
		frame.over = frame.total > this.budgetMs;
		if (this.size === this.capacity) this.evict(this.ring[this.head]);
		else this.size++;
		this.ring[this.head] = frame;
		this.head = (this.head + 1) % this.capacity;
		for (const [stage, ms] of parts) {
			let series = this.series.get(stage);
			if (!series) {
				series = new SortedSeries(this.capacity);
				this.series.set(stage, series);
				this.order.push(stage);
			}
			series.insert(ms);
		}
		this.series.get(TOTAL).insert(frame.total);
		if (frame.over) {
			this.over++;
			this.sessionOver++;
		}
		this.sessionFrames++;
		if (this.visible && !this.paused) {
			this.pending.push(frame);
			if (this.pending.length > this.capacity) this.pending.shift();
			this.timer ??= this.setTimer(() => this.send(), this.intervalMs);
		}
	}

	evict(frame) {
		for (const [stage, ms] of frame.parts) this.series.get(stage)?.remove(ms);
		this.series.get(TOTAL).remove(frame.total);
		if (frame.over) this.over--;
	}

	/** The kept frames, oldest first. */
	frames() {
		const out = [];
		for (let index = 0; index < this.size; index++) out.push(this.ring[(this.head - this.size + index + this.capacity) % this.capacity]);
		return out;
	}

	stats() {
		const describe = (name, series) => ({
			name, count: series.size, p50: series.percentile(0.5), p90: series.percentile(0.9), p99: series.percentile(0.99), max: series.max, mean: series.mean,
			share: this.size ? series.sum / this.size / this.budgetMs : undefined,
		});
		const total = describe('Frame', this.series.get(TOTAL));
		const frames = this.frames();
		const recent = frames.slice(-Math.min(frames.length, 60));
		// Frames of a log without times (t null) have no rate.
		const span = recent.length > 1 && Number.isFinite(recent[0].t) && Number.isFinite(recent[recent.length - 1].t) ? recent[recent.length - 1].t - recent[0].t : 0;
		return {
			frames: this.size, budgetMs: this.budgetMs, totalStage: this.totalStage || undefined,
			fps: span > 0 ? ((recent.length - 1) * 1000) / span : undefined,
			over: this.over, sessionFrames: this.sessionFrames, sessionOver: this.sessionOver, samples: this.samples,
			stages: this.order.filter(name => this.series.get(name).size).map(name => describe(name, this.series.get(name))),
			total, verdict: verdict(total, this.budgetMs),
		};
	}

	/** { stages: { name: [ms] }, total: [ms] } of the kept frames, for a baseline. */
	values() {
		const stages = Object.create(null);
		const total = [];
		for (const frame of this.frames()) {
			for (const [stage, ms] of frame.parts) (stages[stage] ??= []).push(ms);
			total.push(frame.total);
		}
		return { stages, total };
	}

	wire(frame) {
		return { seq: frame.seq, t: frame.t, id: frame.id, parts: frame.parts, total: frame.total, over: frame.over };
	}

	send() {
		if (this.timer !== undefined) this.clearTimer(this.timer);
		this.timer = undefined;
		if (!this.visible || this.paused || !this.pending.length) {
			this.pending = [];
			return;
		}
		const frames = this.pending.map(frame => this.wire(frame));
		this.pending = [];
		this.post({ type: 'frames', frames, stats: this.stats() });
	}

	/** The whole state to the page: after it shows, and after a change that redraws every frame. */
	snapshot() {
		if (this.timer !== undefined) this.clearTimer(this.timer);
		this.timer = undefined;
		this.pending = [];
		if (!this.visible) return;
		this.post({ type: 'reset', frames: this.frames().map(frame => this.wire(frame)), stats: this.stats(), capacity: this.capacity, paused: this.paused, source: this.source, running: this.running, comparison: this.comparison });
	}

	setVisible(visible) {
		this.visible = visible;
		this.snapshot();
	}

	setPaused(paused) {
		this.paused = paused;
		if (paused) this.assembler.clear();
		this.snapshot();
	}

	setSource(source) {
		this.source = source;
		this.snapshot();
	}

	setComparison(comparison) {
		this.comparison = comparison;
		this.snapshot();
	}

	/** A new budget, frame stage or window size: the kept frames are counted again under it. */
	configure({ budgetMs = this.budgetMs, totalStage = this.totalStage, capacity = this.capacity }) {
		if (budgetMs === this.budgetMs && totalStage === this.totalStage && capacity === this.capacity) return;
		const kept = this.frames();
		const { sessionFrames, sessionOver, samples } = this;
		this.budgetMs = budgetMs;
		this.totalStage = totalStage;
		this.capacity = capacity;
		this.reset();
		for (const frame of kept.slice(-capacity)) {
			const stages = new Map(frame.parts);
			if (frame.stage) stages.set(frame.stage, frame.total);
			this.commit({ id: frame.id, t: frame.t, stages });
		}
		this.sessionFrames = sessionFrames;
		this.sessionOver = sessionOver;
		this.samples = samples;
		this.pending = [];
		this.snapshot();
	}

	clear() {
		this.reset();
		this.snapshot();
	}

	dispose() {
		if (this.timer !== undefined) this.clearTimer(this.timer);
		if (this.flushTimer !== undefined) this.clearTimer(this.flushTimer);
		this.timer = this.flushTimer = undefined;
	}
}

module.exports = { FrameBudgetModel, TOTAL };
