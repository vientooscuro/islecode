'use strict';
// Runs `tick` every `intervalMs` while active (the view visible and an app chosen), never two at once: the next tick
// is scheduled when one ends. Inactive, it holds no timer.

class Poller {
	constructor(tick, { intervalMs = 3000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
		this.tick = tick;
		this.intervalMs = intervalMs;
		this.setTimer = setTimer;
		this.clearTimer = clearTimer;
		this.active = false;
		this.timer = undefined;
		this.running = false;
	}

	setActive(active) {
		if (active === this.active) return;
		this.active = active;
		if (active) this.schedule();
		else this.cancel();
	}

	setInterval(intervalMs) {
		this.intervalMs = intervalMs;
		if (this.active && !this.running) {
			this.cancel();
			this.schedule();
		}
	}

	schedule() {
		if (!this.active || this.timer !== undefined || this.running) return;
		this.timer = this.setTimer(() => this.run(), this.intervalMs);
	}

	cancel() {
		if (this.timer !== undefined) this.clearTimer(this.timer);
		this.timer = undefined;
	}

	async run() {
		this.timer = undefined;
		if (!this.active) return;
		this.running = true;
		try {
			await this.tick();
		} catch (error) {
			console.error('[app-state]', error);
		} finally {
			this.running = false;
			this.schedule();
		}
	}

	dispose() {
		this.active = false;
		this.cancel();
	}
}

module.exports = { Poller };
