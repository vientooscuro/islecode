'use strict';
const { Worker } = require('node:worker_threads');
const path = require('node:path');
const { GraphError } = require('./limits');

function open(source, signal) {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const worker = new Worker(path.join(__dirname, 'worker.js'), { workerData: source });
		const apple = source.pid != null || /\.memgraph$/i.test(source.file);
		let closed = false, ready = false, termination, receive, failed;
		const cancel = () => close(signal.reason);
		const fail = () => new GraphError('The memory graph reader stopped unexpectedly.');
		const timeout = setTimeout(() => close(new GraphError('Reading the memory graph timed out.')), 100_000);
		const done = new Promise(resolveExit => worker.once('exit', () => {
			clearTimeout(termination);
			if (!closed) close(fail(), true);
			resolveExit();
		}));

		function close(error, exited = false) {
			if (closed) return done;
			closed = true;
			clearTimeout(timeout);
			signal.removeEventListener('abort', cancel);
			if (!exited) {
				// A synchronously parsing worker cannot process an abort message.
				// Only the Apple reader may have an outstanding child to reap.
				if (!ready && apple) {
					worker.postMessage({ close: true });
					termination = setTimeout(() => worker.terminate(), 1500);
				} else worker.terminate();
			}
			if (error) {
				if (ready) failed?.();
				else void done.then(() => reject(error));
			}
			return done;
		}

		signal.addEventListener('abort', cancel, { once: true });
		worker.on('error', () => close(fail()));
		worker.on('message', message => {
			if (closed) return;
			if (message.error) return close(new GraphError(message.error));
			if (message.ready) {
				clearTimeout(timeout);
				ready = true;
				resolve({
					connect(onResult, onFailure) {
						receive = onResult;
						failed = onFailure;
						if (closed) failed();
					},
					query(query) { if (!closed) worker.postMessage({ query }); },
					dispose() { return close(); },
				});
			} else if (message.result) receive?.(message.result);
		});
	});
}

module.exports = { open };
