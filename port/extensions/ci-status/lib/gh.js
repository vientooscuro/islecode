'use strict';
// The GitHub CLI: every call to GitHub goes through `gh`, which keeps the token. Nothing here reads, logs or stores one.
const childProcess = require('child_process');
const { repoArg, slug, GITHUB } = require('./remotes');

const API_TIMEOUT_MS = 30_000;

class GhError extends Error {
	/** `kind`: missing, signedOut, rateLimited, inProgress, notFound or failed. */
	constructor(kind, message) {
		super(message);
		this.kind = kind;
	}
}

const MESSAGES = {
	missing: 'GitHub CLI (gh) was not found. Install it to see CI runs.',
	signedOut: 'GitHub CLI is not signed in. Sign in to see CI runs.',
	rateLimited: 'GitHub API rate limit reached. CI runs will refresh later.',
};

/** The error of a finished `gh`: what failed in words a person reads, without gh's own stack of hints. */
function classify({ code, stderr = '', spawnError }) {
	if (spawnError) {
		return spawnError.code === 'ENOENT' ? new GhError('missing', MESSAGES.missing) : new GhError('failed', `Could not run gh: ${spawnError.message}`);
	}
	// gh exits 4 when it has no token (cmd/gh/main.go `exitAuth`).
	if (code === 4 || /gh auth login|not logged in|HTTP 401|Bad credentials/i.test(stderr)) {
		return new GhError('signedOut', MESSAGES.signedOut);
	}
	if (/rate limit/i.test(stderr) || /HTTP 429/.test(stderr)) {
		return new GhError('rateLimited', MESSAGES.rateLimited);
	}
	if (/still in progress; logs will be available/i.test(stderr)) {
		return new GhError('inProgress', lastLine(stderr));
	}
	if (/HTTP 404/.test(stderr)) {
		return new GhError('notFound', `Not found on GitHub: ${lastLine(stderr)}`);
	}
	return new GhError('failed', lastLine(stderr) || `gh exited with code ${code}`);
}

function lastLine(text) {
	return text.trim().split('\n').filter(Boolean).at(-1)?.replace(/^gh: /, '') ?? '';
}

// gh asks nothing, prints no colors and checks for no update of itself.
const ENV = { GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', CLICOLOR: '0' };

/**
 * The gh client of one folder. `spawn` is child_process.spawn, replaced by tests; `ghPath` the program, or a function
 * that reads it from the settings at each call.
 */
function createGh({ spawn = childProcess.spawn, ghPath = 'gh', cwd } = {}) {
	const program = () => (typeof ghPath === 'function' ? ghPath() : ghPath);
	/** Runs gh to its end and gives its stdout, or throws a GhError. */
	function run(args, { signal, timeoutMs = API_TIMEOUT_MS } = {}) {
		return new Promise((resolve, reject) => {
			let child;
			try {
				child = spawn(program(), args, { cwd, env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'], signal });
			} catch (spawnError) {
				reject(classify({ spawnError }));
				return;
			}
			const out = [];
			const err = [];
			let settled = false;
			const timer = timeoutMs ? setTimeout(() => child.kill(), timeoutMs) : undefined;
			const finish = value => {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					value instanceof Error ? reject(value) : resolve(value);
				}
			};
			child.stdout.on('data', chunk => out.push(chunk));
			child.stderr.on('data', chunk => err.push(chunk));
			child.on('error', spawnError => finish(spawnError.name === 'AbortError' ? new GhError('failed', 'Cancelled') : classify({ spawnError })));
			child.on('close', code => {
				const stdout = Buffer.concat(out).toString('utf8');
				finish(code === 0 ? stdout : classify({ code, stderr: Buffer.concat(err).toString('utf8') }));
			});
		});
	}

	const api = (repo, path, jq, options) => run(['api', ...(repo.host === GITHUB ? [] : ['--hostname', repo.host]), `repos/${slug(repo)}${path ? `/${path}` : ''}`, ...(jq ? ['--jq', jq] : [])], options);

	return {
		run,
		/** The latest runs, of one branch or of all; pull request lists left out to keep the answer small. */
		listRuns(repo, { branch, perPage = 20 } = {}, options) {
			const query = new URLSearchParams({ per_page: String(perPage), exclude_pull_requests: 'true' });
			if (branch) {
				query.set('branch', branch);
			}
			return api(repo, `actions/runs?${query}`, RUNS_JQ, options);
		},
		listJobs(repo, runId, options) {
			return api(repo, `actions/runs/${runId}/jobs?per_page=100`, JOBS_JQ, options);
		},
		async defaultBranch(repo, options) {
			return (await api(repo, '', '.default_branch', options)).trim();
		},
		rerunFailed(repo, runId) {
			return run(['run', 'rerun', String(runId), '--failed', '-R', repoArg(repo)]);
		},
		cancel(repo, runId) {
			return run(['run', 'cancel', String(runId), '-R', repoArg(repo)]);
		},
		/**
		 * Streams `gh run view --log` (or `--log-failed`) of a run or one job through `onText`, formatted, and stops
		 * gh once `maxBytes` were given. Resolves `{ truncated }`, rejects with a GhError.
		 */
		streamLog(repo, { runId, jobId, failed }, { maxBytes, onText, signal }) {
			const args = ['run', 'view', ...(jobId ? ['--job', String(jobId)] : [String(runId)]), failed ? '--log-failed' : '--log', '-R', repoArg(repo)];
			return new Promise((resolve, reject) => {
				let child;
				try {
					child = spawn(program(), args, { cwd, env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'], signal });
				} catch (spawnError) {
					reject(classify({ spawnError }));
					return;
				}
				const formatter = new LogFormatter();
				const err = [];
				let given = 0;
				let truncated = false;
				const give = text => {
					if (truncated || !text) {
						return;
					}
					const bytes = Buffer.byteLength(text);
					if (given + bytes > maxBytes) {
						const cut = cutToBytes(text, maxBytes - given);
						// Part of a line only when the log so far is empty: one line longer than the cap.
						if (cut.endsWith('\n') || given === 0) {
							onText(cut);
						}
						truncated = true;
						child.kill();
						return;
					}
					given += bytes;
					onText(text);
				};
				child.stdout.on('data', chunk => give(formatter.push(chunk)));
				child.stderr.on('data', chunk => err.push(chunk));
				child.on('error', spawnError => reject(spawnError.name === 'AbortError' ? new GhError('failed', 'Cancelled') : classify({ spawnError })));
				child.on('close', code => {
					if (truncated) {
						resolve({ truncated });
						return;
					}
					give(formatter.end());
					if (truncated || code === 0) {
						resolve({ truncated });
					} else {
						reject(classify({ code, stderr: Buffer.concat(err).toString('utf8') }));
					}
				});
			});
		},
	};
}

// Only the fields the view reads: a page of 20 runs is about 150 KB as GitHub sends it.
const RUNS_JQ = '[.workflow_runs[] | {id, name, workflow_id, display_title, run_number, run_attempt, event, status, conclusion, head_branch, head_sha, html_url, created_at, updated_at, run_started_at, actor: .actor.login}]';
const JOBS_JQ = '[.jobs[] | {id, run_id, name, status, conclusion, html_url, started_at, completed_at, steps: [(.steps // [])[] | {number, name, status, conclusion, started_at, completed_at}]}]';

/** The longest start of `text` of at most `bytes` UTF-8 bytes, cut at a line end when there is one. */
function cutToBytes(text, bytes) {
	let cut = Buffer.from(text, 'utf8').subarray(0, Math.max(0, bytes)).toString('utf8');
	// A cut inside a character leaves U+FFFD.
	cut = cut.replace(/\uFFFD$/, '');
	const newline = cut.lastIndexOf('\n');
	return newline >= 0 ? cut.slice(0, newline + 1) : cut;
}

/**
 * gh prints a log as `<job>\t<step>\t<timestamp> <text>` per line (pkg/cmd/run/view/view.go `displayLogSegments`).
 * The document gets a header where the job or step changes and the text without the prefix, timestamp, colors and
 * the runner's group markers. Chunks may end inside a line or a character.
 */
class LogFormatter {
	constructor() {
		this.pending = '';
		this.decoder = new TextDecoder('utf-8');
		this.section = undefined;
	}

	push(chunk) {
		const text = this.pending + (typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true }));
		const end = text.lastIndexOf('\n');
		if (end < 0) {
			this.pending = text;
			return '';
		}
		this.pending = text.slice(end + 1);
		return text.slice(0, end).split('\n').map(line => this.line(line)).filter(line => line !== undefined).join('');
	}

	end() {
		const rest = this.pending + this.decoder.decode();
		this.pending = '';
		return rest ? (this.line(rest) ?? '') : '';
	}

	line(raw) {
		let line = raw.replace(/\r$/, '');
		let header = '';
		const parts = line.split('\t');
		if (parts.length >= 3) {
			const section = `${parts[0]} \u203a ${parts[1]}`;
			if (section !== this.section) {
				header = `${this.section === undefined ? '' : '\n'}=== ${section} ===\n`;
				this.section = section;
			}
			line = parts.slice(2).join('\t');
		}
		line = line
			.replace(/^\uFEFF/, '')
			.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/, '')
			.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
		if (line.startsWith('##[endgroup]')) {
			return header || undefined;
		}
		line = line.replace(/^##\[group\]/, '\u25b8 ').replace(/^##\[error\]/, 'Error: ').replace(/^##\[warning\]/, 'Warning: ').replace(/^##\[notice\]/, 'Notice: ');
		return `${header}${line}\n`;
	}
}

module.exports = { createGh, classify, GhError, MESSAGES, LogFormatter, cutToBytes, RUNS_JQ, JOBS_JQ };
