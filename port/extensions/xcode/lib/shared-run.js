'use strict';
// One run of a tool for everybody who asks the same question at the same time. A caller that gives up leaves the run to
// the others, and the last one stops it. The run is in the background only while each of its callers is.
const { Background } = require('./background');

/** `start(signal, background)` begins the run. `runs` holds those under way, by `key`. */
function share(runs, key, { signal, background }, start) {
	if (signal?.aborted) return Promise.reject(signal.reason);
	const urgent = !background || background.raised;
	let run = runs.get(key);
	if (!run) {
		const controller = new AbortController();
		const created = run = { controller, background: new Background(), callers: 0 };
		const forget = () => {
			if (runs.get(key) === created) runs.delete(key);
		};
		run.forget = forget;
		if (urgent) void run.background.raise();
		run.result = start(controller.signal, run.background).finally(forget);
		// Each caller hears of a failure through its own promise.
		run.result.catch(() => { });
		runs.set(key, run);
	}
	run.callers++;
	if (urgent) void run.background.raise();
	else background.follow(run.background);
	return new Promise((resolve, reject) => {
		const leave = () => {
			signal?.removeEventListener('abort', abort);
			background?.unfollow(run.background);
			if (--run.callers === 0) {
				run.forget();
				run.controller.abort();
			}
		};
		const abort = () => {
			leave();
			reject(signal.reason);
		};
		signal?.addEventListener('abort', abort, { once: true });
		run.result.then(value => {
			if (signal?.aborted) return;
			leave();
			resolve(value);
		}, error => {
			if (signal?.aborted) return;
			leave();
			reject(error);
		});
	});
}

module.exports = { share };
