'use strict';
// Two builds cannot share a derived data folder: the second xcodebuild ends at once with "database is locked". In an
// Xcode project sourcekit-lsp's build server prepares targets in the background, in the folder Run, Debug and Test use,
// so those wait for it, as Xcode's own builds do.
const LOCKED = /build database .*database is locked/;

const wait = (ms, signal) => new Promise(resolve => {
	const done = () => {
		clearTimeout(timer);
		signal?.removeEventListener('abort', done);
		resolve();
	};
	const timer = setTimeout(done, ms);
	signal?.addEventListener('abort', done, { once: true });
	if (signal?.aborted) {
		done();
	}
});

/**
 * Runs `run(options)` (exec.run's shape) again while it fails on a locked build database. `onWait` is told once,
 * `beforeRetry` clears what the failed attempt left behind.
 */
async function runWhenUnlocked(run, options = {}, { delayMs = 2000, limitMs = 10 * 60_000, onWait, onBlocked, beforeRetry } = {}) {
	const end = Date.now() + limitMs;
	for (let first = true; ; first = false) {
		let locked = false;
		const watch = listener => line => {
			locked ||= LOCKED.test(line);
			listener?.(line);
		};
		const result = await run({ ...options, onStdout: watch(options.onStdout), onStderr: watch(options.onStderr) });
		if (!locked || result.aborted || result.code === 0 || Date.now() >= end) {
			return result;
		}
		if (first) {
			onWait?.();
		}
		onBlocked?.();
		await wait(delayMs, options.signal);
		if (options.signal?.aborted) {
			return { ...result, aborted: true };
		}
		await beforeRetry?.();
	}
}

module.exports = { LOCKED, runWhenUnlocked };
