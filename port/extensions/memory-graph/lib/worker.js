'use strict';
const { workerData, parentPort } = require('node:worker_threads');
const { GraphError } = require('./limits');
const { Explorer } = require('./explorer');

// Keep the parser, indexes and mutable navigation state together. Only bounded
// windows of normalized metadata cross either message boundary.
async function start() {
	const controller = new AbortController();
	let explorer;
	parentPort.on('message', message => {
		if (message.close) {
			controller.abort();
			if (explorer) parentPort.close();
			return;
		}
		if (explorer) {
			const result = explorer.request(message.query);
			if (result) parentPort.postMessage({ result });
		}
	});
	try {
		const { file, pid, model } = workerData;
		const data = model ?? (file ? await require('./snapshot').readSnapshot(file, controller.signal)
			: await require('./apple').readApple({ pid }, controller.signal));
		controller.signal.throwIfAborted();
		explorer = new Explorer(data);
		parentPort.postMessage({ ready: true });
	} catch (error) {
		if (!controller.signal.aborted) parentPort.postMessage({ error: error instanceof GraphError ? error.message : 'Could not read the selected memory graph.' });
		parentPort.close();
	}
}

start();
