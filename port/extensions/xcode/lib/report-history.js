'use strict';
const path = require('node:path');
const { createLog, text } = require('./report-log');

const ACTIONS = new Map([
	['build', 'Build'], ['run', 'Run'], ['test', 'Test'], ['clean', 'Clean'],
	['resolve', 'Resolve Packages'], ['build-for-testing', 'Build for Testing'],
]);
const LIMIT = 20;

function resultStatus(result, delegated) {
	if (result?.aborted || result?.cancelled) return 'cancelled';
	if (result === false || result?.code !== undefined && result.code !== 0) return 'failed';
	if (delegated && result !== true && result?.code !== 0) return 'delegated';
	return 'succeeded';
}

function projectName(container) {
	return text(container?.name ?? path.basename(container?.path ?? '').replace(/\.xc(?:workspace|odeproj)$/, ''), 96);
}

// One instance per extension environment. Captured output and exceptions go to
// the original caller only. History retains no process options or callbacks.
function createHistory({ workspace, changed, cancelFor }) {
	let nextId = 0;
	const entries = [];

	async function record(meta, options, execute, delegated) {
		const scope = workspace();
		const action = ACTIONS.get(meta.action);
		if (!scope || !action) return execute(options, () => {});
		const project = projectName(meta.container ?? scope.container);
		const info = {
			id: ++nextId, action, project, scheme: text(meta.scheme, 96), configuration: text(meta.configuration, 64),
			destination: text(meta.destination, 80), started: Date.now(), status: 'running', delegated,
		};
		const log = createLog({ roots: scope.roots, cwd: options.cwd ?? scope.roots[0], project });
		const entry = { info, log, cancel: meta.cancel ?? cancelFor?.(options.signal) };
		entries.unshift(entry);
		if (entries.length > LIMIT) entries.pop();
		changed(entry, 'started');
		const active = () => info.status === 'running' && entries.includes(entry);
		const listen = callback => line => {
			if (active()) {
				const row = log.append(line);
				if (row) changed(entry, row.severity ? 'issue' : 'step');
			}
			callback?.(line);
		};
		function retry() {
			if (!active()) return;
			log.retry();
			changed(entry, 'retry');
		}
		try {
			const result = await execute({
				...options, onStdout: listen(options.onStdout), onStderr: listen(options.onStderr),
			}, retry);
			info.status = options.signal?.aborted ? 'cancelled' : resultStatus(result, delegated);
			return result;
		} catch (error) {
			info.status = options.signal?.aborted || ['AbortError', 'Canceled', 'CancellationError'].includes(error?.name) ? 'cancelled' : 'failed';
			throw error;
		} finally {
			entry.cancel = undefined;
			info.finished = Date.now();
			if (entries.includes(entry)) changed(entry, 'finished');
		}
	}

	return {
		entries,
		run: (meta, options, execute) => record(meta, options, execute, false),
		delegate: (meta, execute) => record(meta, {}, () => execute(), true),
		clear() { entries.length = 0; },
	};
}

module.exports = { createHistory, projectName };
