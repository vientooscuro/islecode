'use strict';
// The runs of ours that have not ended. A stopped one can take seconds to (exec.run kills after 5 s), longer than the
// workbench waits before a Restart starts the next, which would then find the simulator or the build folder still taken.

/** Returns the function to call when the run is over. */
function track(env, signal) {
	const done = Promise.withResolvers();
	const run = { signal, done: done.promise };
	const runs = env.runs ??= new Set();
	runs.add(run);
	return () => {
		runs.delete(run);
		done.resolve();
	};
}

/** Resolves once every run told to stop is over; rejects when `signal` aborts first. Undefined when none is ending. */
function ending(env, signal) {
	const pending = [];
	for (const run of env.runs ?? []) if (run.signal.aborted) pending.push(run.done);
	if (!pending.length) return;
	return new Promise((resolve, reject) => {
		const cancel = () => reject(signal.reason);
		if (signal.aborted) return cancel();
		signal.addEventListener('abort', cancel, { once: true });
		void Promise.all(pending).then(() => {
			signal.removeEventListener('abort', cancel);
			resolve();
		});
	});
}

module.exports = { track, ending };
