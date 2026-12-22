'use strict';
// Why the failed jobs failed, asked only when a person looks: the job's log streamed through lib/extract.js, its
// places located in the working tree, and the job's history. No vscode here. Only the extracted lines are kept.
const { Extractor } = require('./extract');
const { verdict, verdictLabel } = require('./history');
const { reproduceCommand } = require('./summary');
const { parseRuns, parseJobs } = require('./model');
const { slug } = require('./remotes');

const MAX_KEPT = 30;
const HISTORY_TTL_MS = 5 * 60_000;
// A read that may work later (rate limit, network) is kept this long, so a redraw does not ask again at once.
const RETRY_MS = 60_000;
const WORKFLOW = /^\.github\/workflows\/[^/\\]+\.ya?ml$/;

const LOG_ERRORS = {
	notFound: 'The log has expired or was deleted.',
	forbidden: 'GitHub does not let this account read the log.',
};

class FailureStore {
	/** `gh` from lib/gh.js, `git(args)`, `locator` from lib/locate.js, `onChange(entry)` after each analysis. */
	constructor({ gh, git, locator, onChange = () => {}, now = Date.now }) {
		Object.assign(this, { gh, git, locator, onChange, now });
		this.entries = new Map();
		this.cache = new Map();
		this.defaults = new Map();
	}

	/** The finished analysis of a job, if any. */
	get(jobId) {
		return this.fresh(jobId)?.analysis;
	}

	fresh(jobId) {
		const entry = this.entries.get(jobId);
		return entry?.analysis?.retry && this.now() - entry.at > RETRY_MS ? undefined : entry;
	}

	/** The finished analyses as `{ run, job, analysis }`. */
	all() {
		return [...this.entries.values()].filter(entry => entry.analysis);
	}

	/** The analysis of a failed job, started once; rejects with `Cancelled` when cancelled. */
	analyze(repo, run, job) {
		let entry = this.fresh(job.id);
		if (!entry) {
			const controller = new AbortController();
			entry = { run, job, controller, analysis: undefined };
			this.entries.set(job.id, entry);
			for (const [id] of this.entries) {
				if (this.entries.size <= MAX_KEPT) {
					break;
				}
				this.drop(id);
			}
			entry.promise = this.load(repo, run, job, controller.signal).then(
				analysis => {
					if (controller.signal.aborted) {
						throw new Error('Cancelled');
					}
					entry.analysis = analysis;
					entry.at = this.now();
					this.onChange(entry);
					return analysis;
				},
				error => {
					if (this.entries.get(job.id) === entry) {
						this.entries.delete(job.id);
					}
					throw error;
				},
			);
		}
		return entry.promise;
	}

	async load(repo, run, job, signal) {
		const step = job.steps.find(item => item.state === 'failure');
		const extractor = new Extractor(step);
		const history = this.history(repo, run, job, signal).catch(() => undefined);
		let error;
		let retry = false;
		try {
			await this.gh.streamJobLog(repo, job.id, { onLine: line => extractor.push(line), signal });
		} catch (failure) {
			if (signal.aborted) {
				throw failure;
			}
			const known = failure.kind === 'notFound' ? 'notFound' : /HTTP 403/.test(failure.message) ? 'forbidden' : undefined;
			error = LOG_ERRORS[known] ?? `Could not read the log: ${failure.message}`;
			retry = !known;
		}
		const result = error ? { causes: [], total: 0, tail: [], exitCode: undefined } : extractor.result();
		for (const cause of result.causes) {
			cause.location = await this.locator.locate(cause, run.sha).catch(() => ({ status: 'unknown' }));
		}
		const found = await history;
		return { ...result, error, retry, step: step?.name, verdict: found, label: verdictLabel(found), command: await this.command(run, step) };
	}

	async command(run, step) {
		if (!step || !WORKFLOW.test(run.path ?? '') || !/^[0-9a-f]{40}$/.test(run.sha)) {
			return undefined;
		}
		const yaml = await this.git(['show', `${run.sha}:${run.path}`]).catch(() => undefined);
		return yaml === undefined ? undefined : reproduceCommand(yaml, step.name);
	}

	async history(repo, run, job, signal) {
		if (typeof run.workflowId !== 'number') {
			return undefined;
		}
		const name = slug(repo);
		if (!this.defaults.has(name)) {
			this.defaults.set(name, await this.gh.defaultBranch(repo, { signal }));
		}
		const ask = async (key, fetch) => {
			const cached = this.cache.get(key);
			if (cached && this.now() - cached.at < HISTORY_TTL_MS) {
				return cached.value;
			}
			const value = await fetch(cached);
			this.cache.delete(key);
			this.cache.set(key, { at: this.now(), ...value.entry, value: value.data });
			if (this.cache.size > 4 * MAX_KEPT) {
				this.cache.delete(this.cache.keys().next().value);
			}
			return value.data;
		};
		return verdict({
			run,
			job,
			defaultBranch: this.defaults.get(name),
			runs: branch =>
				ask(`runs ${name} ${run.workflowId} ${branch ?? ''}`, async cached => {
					const { body, etag } = await this.gh.workflowRuns(repo, run.workflowId, { branch, etag: cached?.etag, signal });
					return { data: body === undefined ? cached.value : parseRuns(body), entry: { etag } };
				}),
			jobs: item => ask(`jobs ${name} ${item.id} ${item.attempt}`, async () => ({ data: parseJobs(await this.gh.listAllJobs(repo, item.id, { signal })) })),
		});
	}

	drop(jobId) {
		const entry = this.entries.get(jobId);
		if (entry) {
			this.entries.delete(jobId);
			if (!entry.analysis) {
				entry.controller.abort();
			}
		}
	}

	/** Stops what is still being read for a job or a run the person closed; what is read stays. */
	cancel({ jobId, runId }) {
		for (const [id, entry] of this.entries) {
			// Closing a row also forgets a failed read, so opening it again asks again.
			if ((!entry.analysis || entry.analysis.retry) && (id === jobId || entry.run.id === runId)) {
				this.drop(id);
			}
		}
	}

	clear() {
		for (const id of [...this.entries.keys()]) {
			this.drop(id);
		}
		this.cache.clear();
		this.defaults.clear();
	}
}

module.exports = { FailureStore };
