'use strict';
// When to ask GitHub again. Only while `active` (the window focused and the view or the status item shown): often
// while a run is going, rarely otherwise, and less and less often after errors, at least 10 minutes after a rate limit.

const MAX_BACKOFF_MS = 15 * 60_000;
const RATE_LIMIT_MS = 10 * 60_000;

/** The wait after a refresh: `result` is `{ ok, inProgress }` or `{ ok: false, rateLimited }`, `errors` counts the failures in a row. */
function nextDelay(result, errors, { activeMs, idleMs }) {
	if (result.ok) {
		return result.inProgress ? activeMs : idleMs;
	}
	const backoff = Math.min(MAX_BACKOFF_MS, activeMs * 2 ** Math.min(errors - 1, 10));
	return result.rateLimited ? Math.max(backoff, RATE_LIMIT_MS) : backoff;
}

class Poller {
	/**
	 * `refresh()` resolves `{ ok, inProgress, rateLimited }`; `intervals()` gives `{ activeMs, idleMs }`; `timers` and
	 * `now` are replaced by tests.
	 */
	constructor({ refresh, intervals, timers = { setTimeout, clearTimeout }, now = Date.now }) {
		this.refresh = refresh;
		this.intervals = intervals;
		this.timers = timers;
		this.now = now;
		this.active = false;
		this.timer = undefined;
		this.running = undefined;
		this.again = false;
		this.errors = 0;
		this.lastAt = undefined;
		this.lastResult = undefined;
		this.delay = 0;
		this.disposed = false;
	}

	/** Polling starts on the first activation and pauses when inactive; a refresh already due runs at once. */
	setActive(active) {
		if (this.active === active) {
			return;
		}
		this.active = active;
		if (!active) {
			this.clear();
			return;
		}
		if (this.running) {
			return;
		}
		const due = this.lastAt === undefined ? 0 : this.lastAt + this.delay - this.now();
		due <= 0 ? void this.refreshNow() : this.schedule(due);
	}

	/** A refresh now (a click, a branch switch, a new scope); one asked for while one runs follows it. */
	refreshNow() {
		if (this.disposed) {
			return Promise.resolve();
		}
		if (this.running) {
			this.again = true;
			return this.running;
		}
		this.clear();
		this.running = (async () => {
			let result;
			try {
				result = await this.refresh();
			} catch {
				result = { ok: false };
			}
			this.errors = result.ok ? 0 : this.errors + 1;
			this.lastResult = result;
			this.lastAt = this.now();
			this.delay = nextDelay(result, this.errors, this.intervals());
			this.running = undefined;
			if (this.again) {
				this.again = false;
				// The rate limit still holds whatever asked.
				if (!result.rateLimited) {
					return this.refreshNow();
				}
			}
			if (this.active) {
				this.schedule(this.delay);
			}
		})();
		return this.running;
	}

	/** New intervals from the settings: the wait from the last refresh is measured again. */
	reschedule() {
		if (this.lastResult === undefined || this.running || !this.active) {
			return;
		}
		this.delay = nextDelay(this.lastResult, this.errors, this.intervals());
		this.schedule(Math.max(0, this.lastAt + this.delay - this.now()));
	}

	schedule(ms) {
		this.clear();
		if (!this.disposed) {
			this.timer = this.timers.setTimeout(() => {
				this.timer = undefined;
				void this.refreshNow();
			}, ms);
		}
	}

	clear() {
		if (this.timer !== undefined) {
			this.timers.clearTimeout(this.timer);
			this.timer = undefined;
		}
	}

	dispose() {
		this.disposed = true;
		this.clear();
	}
}

module.exports = { Poller, nextDelay, MAX_BACKOFF_MS, RATE_LIMIT_MS };
