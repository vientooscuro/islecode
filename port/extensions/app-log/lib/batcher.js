'use strict';
// Collects records and hands them over at most once per interval, so a burst of lines is one message to the page, not
// one per line. Inactive (the view hidden, or paused), it keeps nothing: the page asks for the whole buffer when it
// comes back.

class Batcher {
	constructor(flush, { intervalMs = 100, limit = Infinity, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
		this.onFlush = flush;
		this.intervalMs = intervalMs;
		this.limit = limit;
		this.setTimer = setTimer;
		this.clearTimer = clearTimer;
		this.pending = [];
		this.dropped = 0;
		this.timer = undefined;
		this.active = false;
	}

	add(record) {
		if (!this.active) return;
		this.pending.push(record);
		// More than the page keeps would be evicted on arrival: send the newest only and say how many were skipped.
		if (this.pending.length > this.limit * 2) {
			this.dropped += this.pending.length - this.limit;
			this.pending = this.pending.slice(-this.limit);
		}
		this.timer ??= this.setTimer(() => this.flush(), this.intervalMs);
	}

	flush() {
		if (this.timer !== undefined) this.clearTimer(this.timer);
		this.timer = undefined;
		if (!this.pending.length) return;
		let records = this.pending;
		let dropped = this.dropped;
		if (records.length > this.limit) {
			dropped += records.length - this.limit;
			records = records.slice(-this.limit);
		}
		this.pending = [];
		this.dropped = 0;
		this.onFlush(records, dropped);
	}

	setActive(active) {
		this.active = active;
		if (!active) this.reset();
	}

	reset() {
		if (this.timer !== undefined) this.clearTimer(this.timer);
		this.timer = undefined;
		this.pending = [];
		this.dropped = 0;
	}

	dispose() {
		this.setActive(false);
	}
}

module.exports = { Batcher };
