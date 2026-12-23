'use strict';

/** What a person dismissed or stopped: never reported. */
function cancelled() {
	return Object.assign(new Error('Cancelled'), { name: 'AbortError' });
}

/** A failure with one thing to do about it. */
function failure(message, title, command, ...args) {
	return Object.assign(new Error(message), title && { action: { title, command, args } });
}

/** For what cannot be cancelled itself: stops waiting for it once the signal aborts. */
function until(promise, signal) {
	return new Promise((done, fail) => {
		const abort = () => fail(cancelled());
		if (signal.aborted) return abort();
		signal.addEventListener('abort', abort, { once: true });
		Promise.resolve(promise).then(done, fail).finally(() => signal.removeEventListener('abort', abort));
	});
}

const EDIT_SCHEME = ['Edit Scheme', 'rscode.schemes.edit'];
/** The task that failed last, with its problems and the end of its terminal. */
const SEND_TO_AGENT = ['Send to Agent', 'islecode.agents.sendTask'];

module.exports = { cancelled, failure, until, EDIT_SCHEME, SEND_TO_AGENT };
