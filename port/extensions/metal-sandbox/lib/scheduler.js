'use strict';
// Runs of one panel: requests within `delay` merge into one run, a new run aborts the one in flight, and while the
// panel is hidden requests only wait for it to show again.

class RunScheduler {
	constructor({ run, delay = 300, timers = { setTimeout, clearTimeout } }) {
		this.runner = run;
		this.delay = delay;
		this.timers = timers;
		this.timer = undefined;
		this.reasons = new Set();
		this.controller = undefined;
		this.active = true;
		this.current = Promise.resolve();
		this.disposed = false;
	}

	/** Asks for a run; `reason` tells the run what changed ('source', 'kernel', 'values', ...). */
	request(reason, delay = this.delay) {
		if (this.disposed) return;
		this.reasons.add(reason);
		this.timers.clearTimeout(this.timer);
		this.timer = undefined;
		if (!this.active) return;
		this.timer = this.timers.setTimeout(() => this.fire(), delay);
	}

	get pending() {
		return this.reasons.size > 0;
	}

	setActive(active) {
		this.active = active;
		if (!active) {
			this.timers.clearTimeout(this.timer);
			this.timer = undefined;
		} else if (this.pending && !this.timer) {
			this.timer = this.timers.setTimeout(() => this.fire(), 0);
		}
	}

	fire() {
		this.timer = undefined;
		if (this.disposed || !this.active || !this.pending) return this.current;
		const reasons = this.reasons;
		this.reasons = new Set();
		this.controller?.abort();
		const controller = new AbortController();
		this.controller = controller;
		this.current = Promise.resolve()
			.then(() => this.runner(controller.signal, reasons))
			.catch(() => {})
			.finally(() => {
				if (this.controller === controller) this.controller = undefined;
			});
		return this.current;
	}

	cancel() {
		this.timers.clearTimeout(this.timer);
		this.timer = undefined;
		this.controller?.abort();
	}

	dispose() {
		this.disposed = true;
		this.cancel();
	}
}

module.exports = { RunScheduler };
