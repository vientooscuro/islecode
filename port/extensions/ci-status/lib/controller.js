'use strict';
// The CI state of one folder: its repository, the checked-out branch, the chosen scope and the runs of the last
// refresh. No vscode here: extension.js shows it, tests drive it with recorded gh output.
const { parseRuns, parseJobs, scopeSummary, newFailures } = require('./model');
const { parseGitConfig, githubRemotes, chooseRepository, slug } = require('./remotes');

const SCOPE_KEY = 'rscode.ciStatus.scope';
const REPO_KEY = 'rscode.ciStatus.repository';
const SCOPES = ['branch', 'repository'];

class Controller {
	/**
	 * `gh` from lib/gh.js; `git(args)` resolves git's stdout in the folder; `currentBranch()` the checked-out branch
	 * or undefined; `storage` is the workspace state; `settings()` gives `{ hosts, maxRuns }`; `onChange()` redraws;
	 * `onFailure(run)` tells the user.
	 */
	constructor({ gh, git, currentBranch, storage, settings, onChange = () => {}, onFailure = () => {}, now = Date.now }) {
		Object.assign(this, { gh, git, currentBranch, storage, settings, onChange, onFailure, now });
		this.scope = SCOPES.includes(storage.get(SCOPE_KEY)) ? storage.get(SCOPE_KEY) : 'branch';
		this.choice = { kind: 'none' };
		this.repo = undefined;
		this.branch = undefined;
		this.runs = [];
		this.defaultBranch = undefined;
		this.defaultRuns = undefined;
		this.problem = undefined;
		this.loaded = false;
		this.states = new Map();
		this.jobsCache = new Map();
		this.github = [];
	}

	/** Reads the remotes; `{ kind }` of the choice: `none` leaves the folder alone, `ask` waits for a pick. */
	async discover() {
		let output = '';
		try {
			output = await this.git(['config', '--get-regexp', '^remote\\.']);
		} catch {
			// git exits 1 when nothing matches: no remote.
		}
		const remotes = parseGitConfig(output);
		const { hosts } = this.settings();
		const before = this.repo && slug(this.repo);
		this.github = githubRemotes(remotes, hosts);
		this.choice = chooseRepository(remotes, { hosts, picked: this.storage.get(REPO_KEY) });
		this.repo = this.choice.kind === 'chosen' ? this.choice.repo : undefined;
		if ((this.repo && slug(this.repo)) !== before) {
			this.runs = [];
			this.defaultBranch = this.defaultRuns = undefined;
			this.loaded = false;
			this.states.clear();
			this.jobsCache.clear();
		}
		this.onChange();
		return this.choice;
	}

	/** The GitHub remotes to pick from. */
	candidates() {
		return this.github;
	}

	async pickRepository(name) {
		await this.storage.update(REPO_KEY, name);
		return this.discover();
	}

	async setScope(scope) {
		if (!SCOPES.includes(scope) || scope === this.scope) {
			return;
		}
		this.scope = scope;
		// The other scope's runs would sum up wrong until the refresh that follows.
		this.runs = [];
		this.defaultRuns = undefined;
		this.loaded = false;
		await this.storage.update(SCOPE_KEY, scope);
		this.onChange();
	}

	/** One poll: the runs of the scope. Resolves what lib/poller.js needs, never rejects. */
	async refresh() {
		if (!this.repo) {
			return { ok: true, inProgress: false };
		}
		const repo = this.repo;
		try {
			this.branch = await this.currentBranch();
			const { maxRuns } = this.settings();
			let runs;
			let defaultRuns;
			if (this.scope === 'repository') {
				this.defaultBranch ??= await this.gh.defaultBranch(repo);
				runs = parseRuns(await this.gh.listRuns(repo, { perPage: maxRuns }));
				// A second call only when the default branch has no run among the latest of all branches.
				defaultRuns = runs.some(run => run.branch === this.defaultBranch) ? undefined : parseRuns(await this.gh.listRuns(repo, { branch: this.defaultBranch, perPage: 10 }));
			} else {
				runs = this.branch ? parseRuns(await this.gh.listRuns(repo, { branch: this.branch, perPage: maxRuns })) : [];
			}
			if (this.repo !== repo) {
				return { ok: true, inProgress: false };
			}
			for (const run of newFailures(this.states, runs, this.branch)) {
				this.onFailure(run);
			}
			// Only the runs of this refresh: the map stays as small as the list.
			this.states = new Map([...runs, ...(defaultRuns ?? [])].map(run => [run.id, run.state]));
			this.runs = runs;
			this.defaultRuns = defaultRuns;
			this.problem = undefined;
			this.loaded = true;
			this.onChange();
			const inProgress = runs.some(run => run.state === 'inProgress' || run.state === 'queued');
			return { ok: true, inProgress };
		} catch (error) {
			this.problem = { kind: error.kind ?? 'failed', message: error.message };
			this.onChange();
			return { ok: false, rateLimited: error.kind === 'rateLimited' };
		}
	}

	summary() {
		return scopeSummary(this.scope, { runs: this.runs, branch: this.branch, defaultBranch: this.defaultBranch, defaultRuns: this.defaultRuns });
	}

	/** The jobs of a run, asked again only while the run changes. */
	async jobs(run) {
		const cached = this.jobsCache.get(run.id);
		if (cached && cached.updatedAt === run.updatedAt && run.state !== 'inProgress' && run.state !== 'queued') {
			return cached.jobs;
		}
		const jobs = parseJobs(await this.gh.listJobs(this.repo, run.id));
		this.jobsCache.set(run.id, { updatedAt: run.updatedAt, jobs });
		// Only the runs on screen keep theirs.
		const shown = new Set(this.runs.map(item => item.id));
		for (const id of this.jobsCache.keys()) {
			if (!shown.has(id) && id !== run.id) {
				this.jobsCache.delete(id);
			}
		}
		return jobs;
	}
}

module.exports = { Controller, SCOPE_KEY, REPO_KEY };
