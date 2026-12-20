'use strict';
const path = require('node:path');
const { createLog, text } = require('./report-log');
const { initial, measurement, stepPhase } = require('./build-progress');

const ACTIONS = new Map([
	['build', 'Build'], ['run', 'Run'], ['test', 'Test'], ['clean', 'Clean'],
	['resolve', 'Resolve Packages'], ['build-for-testing', 'Build for Testing'], ['archive', 'Archive'],
]);
const LIMIT = 20;
const inactive = { line() {}, diagnostic() {}, finish() {} };

function projectName(container) {
	return text(container?.name ?? path.basename(container?.path ?? '').replace(/\.(?:xcworkspace|xcodeproj)$/, ''), 96);
}

// One instance per extension environment. Captured output and exceptions go to
// the original caller only. History retains no process options or callbacks.
function createHistory({ workspace, changed, cancelFor }) {
	let nextId = 0;
	const entries = [];

	function start(meta, options) {
		const scope = workspace();
		const action = ACTIONS.get(meta.action);
		if (!scope || !action) return;
		const project = projectName(meta.container ?? scope.container);
		const info = {
			id: ++nextId, action, project, scheme: text(meta.scheme, 96), configuration: text(meta.configuration, 64),
			destination: text(meta.destination, 80), started: Date.now(), status: 'running', delegated: !options,
		};
		const log = createLog({ roots: scope.roots, cwd: options?.cwd ?? scope.root ?? scope.roots[0], project, onStep });
		const entry = { info, log, progress: initial(action), cancel: meta.cancel ?? cancelFor?.(options?.signal) };
		entries.unshift(entry);
		if (entries.length > LIMIT) entries.pop();
		changed(entry, 'started');
		const active = () => info.status === 'running' && entries.includes(entry);
		function onStep(event) {
			const phase = stepPhase(event);
			if (!entry.progress || !phase || phase === entry.progress.phase || action === 'Clean') return;
			entry.progress = phase === 'Running Tests' ? { phase } : { ...entry.progress, phase };
			changed(entry, 'progress');
		}
		function progress(value) {
			if (!active() || !entry.progress || entry.progress.phase === 'Running Tests') return;
			const amount = measurement(value);
			if (!amount) return;
			entry.progress = { phase: entry.progress.phase, ...amount };
			changed(entry, 'progress');
		}
		const receive = append => value => {
			if (!active()) return;
			const row = append(value);
			if (row) changed(entry, row.severity ? 'issue' : 'step');
		};
		const appendLine = receive(log.append);
		return {
			line(value) {
				if (typeof value === 'string' && value.startsWith('Building ')) {
					const match = /^Building (\d{1,9}) of (\d{1,9}) tasks$/.exec(value);
					if (match) return progress({ completed: Number(match[1]), total: Number(match[2]) });
				}
				appendLine(value);
			},
			progress,
			// A delegated launch can keep its terminal open for the lifetime of the app.
			buildEnded() {
				if (!active()) return;
				entry.progress = undefined;
				changed(entry, 'built');
			},
			diagnostic: receive(log.diagnostic),
			waiting() {
				if (!active()) return;
				entry.progress = { phase: 'Waiting for Build Lock' };
				changed(entry, 'progress');
			},
			retry() {
				if (!active()) return;
				log.retry();
				entry.progress = initial(action);
				changed(entry, 'retry');
			},
			finish({ code, aborted } = {}) {
				if (!active()) return;
				info.status = aborted ? 'cancelled' : code === 0 ? 'succeeded' : code === undefined && info.delegated ? 'delegated' : 'failed';
				entry.cancel = undefined;
				info.finished = Date.now();
				changed(entry, 'finished');
			},
		};
	}

	async function run(meta, options, execute) {
		const session = start(meta, options);
		if (!session) return execute(options, () => {});
		const listen = callback => line => {
			session.line(line);
			callback?.(line);
		};
		try {
			const result = await execute({
				...options, onStdout: listen(options.onStdout), onStderr: listen(options.onStderr), onBuildProgress: session.progress,
			}, session.retry, session.waiting);
			session.finish({ code: result?.code, aborted: result?.aborted || options.signal?.aborted });
			return result;
		} catch (error) {
			session.finish({ aborted: options.signal?.aborted || ['AbortError', 'Canceled', 'CancellationError'].includes(error?.name) });
			throw error;
		}
	}

	return { entries, run, start: meta => start(meta) ?? inactive, clear() { entries.length = 0; } };
}

module.exports = { createHistory, projectName };
