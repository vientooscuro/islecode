'use strict';
// The read-only `ci-status:` documents of job and run logs. A log streams in: the document shows what came so far and
// is told to update at most every `throttleMs`, and stops at the size cap with a line that says so.

const SCHEME = 'ci-status';

/** The path and query of a log document: the path names the tab, the query says what to fetch. */
function logLocation({ repo, runId, jobId, failed, title }) {
	const query = new URLSearchParams({ host: repo.host, repo: `${repo.owner}/${repo.name}`, run: String(runId) });
	if (jobId) {
		query.set('job', String(jobId));
	}
	if (failed) {
		query.set('failed', '1');
	}
	const name = `${title}${failed ? ' (Failed Steps)' : ''}`.replace(/[\\/:*?"<>|\n]+/g, ' ').trim() || 'Log';
	return { path: `/${name}.log`, query: query.toString() };
}

function parseLogQuery(query) {
	const params = new URLSearchParams(query);
	const [owner, name] = (params.get('repo') ?? '').split('/');
	return { repo: { host: params.get('host') ?? 'github.com', owner, name }, runId: params.get('run'), jobId: params.get('job') ?? undefined, failed: params.get('failed') === '1' };
}

const LOADING = 'Loading log...\n';

class LogStore {
	/** `fire(key)` tells the editor that document `key` changed; `maxBytes()` reads the cap setting. */
	constructor({ gh, fire, maxBytes, throttleMs = 400, timers = { setTimeout, clearTimeout } }) {
		Object.assign(this, { gh, fire, maxBytes, throttleMs, timers });
		this.logs = new Map();
	}

	/** The text of `key` so far; the first call starts the download. */
	text(key, query) {
		let log = this.logs.get(key);
		if (!log) {
			log = this.start(key, parseLogQuery(query));
		}
		return log.text ? log.text + (log.done ? '' : '\n[Loading...]\n') : (log.done ? '' : LOADING);
	}

	start(key, request) {
		const controller = new AbortController();
		const log = { text: '', done: false, timer: undefined, controller };
		this.logs.set(key, log);
		const changed = () => {
			if (log.timer === undefined && !log.done) {
				log.timer = this.timers.setTimeout(() => {
					log.timer = undefined;
					this.fire(key);
				}, this.throttleMs);
			}
		};
		const maxBytes = this.maxBytes();
		this.gh
			.streamLog(request.repo, request, { maxBytes, signal: controller.signal, onText: text => ((log.text += text), changed()) })
			.then(
				({ truncated }) => {
					if (truncated) {
						log.text += `\n[Log truncated at ${formatBytes(maxBytes)}. The whole log: Open in Browser, or raise rscode.ciStatus.logMaxSizeMB.]\n`;
					} else if (!log.text) {
						log.text = '[The log is empty.]\n';
					}
				},
				error => {
					const message = error.kind === 'inProgress' ? `${error.message}\n\nThe log of a running job is in the browser (Open in Browser).` : `Could not load the log: ${error.message}`;
					log.text += `${log.text ? '\n' : ''}${message}\n`;
				},
			)
			.finally(() => {
				if (this.logs.get(key) !== log) {
					return;
				}
				log.done = true;
				if (log.timer !== undefined) {
					this.timers.clearTimeout(log.timer);
					log.timer = undefined;
				}
				this.fire(key);
			});
		return log;
	}

	/** A closed document frees its text and stops its download. */
	close(key) {
		const log = this.logs.get(key);
		if (log) {
			this.logs.delete(key);
			if (log.timer !== undefined) {
				this.timers.clearTimeout(log.timer);
			}
			if (!log.done) {
				log.controller.abort();
			}
		}
	}

	dispose() {
		for (const key of [...this.logs.keys()]) {
			this.close(key);
		}
	}
}

function formatBytes(bytes) {
	return bytes >= 1024 * 1024 ? `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB` : `${Math.round(bytes / 1024)} KB`;
}

/**
 * One fold per step: from its `=== job › step ===` header, or a `▸ Run` group when gh cannot name the steps, to the
 * next one.
 */
function stepFolds(lines) {
	const folds = [];
	let start;
	const close = end => {
		if (start !== undefined && end > start) {
			folds.push({ start, end });
		}
	};
	lines.forEach((line, index) => {
		const header = /^=== .+ ===$/.test(line);
		if (header || line.startsWith('\u25b8 Run ')) {
			// The blank line before a header stays outside.
			close(index - (header ? 2 : 1));
			start = index;
		}
	});
	let end = lines.length - 1;
	while (end > 0 && !lines[end]) {
		end--;
	}
	close(end);
	return folds;
}

module.exports = { stepFolds, SCHEME, LogStore, logLocation, parseLogQuery, formatBytes };
