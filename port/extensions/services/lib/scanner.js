'use strict';
// One reading of the system at a time, repeated while somebody looks, slower when the reading is slow.

const fs = require('fs');
const { parseWorktrees, parseDocker, DOCKER_FORMAT } = require('./parse');
const { buildRows } = require('./group');
const { run } = require('./system');
const { plain } = require('./mask');

// The repository's own configuration must not make git run anything.
const GIT_SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit'];
const GIT_ENV = { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

const EVERY = 3000;
const SLOWEST = 60_000;

const delayAfter = duration => Math.min(SLOWEST, Math.max(EVERY, duration * 6));

const basename = path => path.slice(path.lastIndexOf('/') + 1);

/** The name of the repository a folder is in, else of the folder itself. */
async function projectName(cwd, home) {
	for (let folder = cwd; folder.length > 1 && folder !== home; folder = folder.slice(0, folder.lastIndexOf('/'))) {
		if (await fs.promises.access(`${folder}/.git`).then(() => true, () => false)) {
			return basename(folder);
		}
	}
	return cwd === home ? '' : basename(cwd);
}

const real = path => fs.promises.realpath(path).catch(() => path);

class Scanner {
	constructor({ system, folders, terminals, trusted, onRows, exec = run, self = process.pid, uid = process.getuid?.(), home }) {
		Object.assign(this, { system, folders, terminals, trusted, onRows, exec, self, uid, home });
		this.cwds = new Map();
		this.names = new Map();
		this.places = { at: 0, key: '', value: [] };
		this.containers = { after: 0, value: [] };
		this.docker = 'docker';
		this.duration = 0;
		this.active = false;
	}

	setActive(active) {
		if (active === this.active) {
			return;
		}
		this.active = active;
		clearTimeout(this.timer);
		if (active) {
			void this.tick();
		}
	}

	async tick() {
		clearTimeout(this.timer);
		await this.scan().catch(() => undefined);
		if (this.active) {
			clearTimeout(this.timer);
			this.timer = setTimeout(() => void this.tick(), delayAfter(this.duration));
		}
	}

	/** Calls made while a reading runs share it. */
	scan() {
		this.pending ??= this.read().finally(() => (this.pending = undefined));
		return this.pending;
	}

	async read() {
		const started = Date.now();
		try {
			const { listening, hidden } = await this.system.listening();
			const table = await this.system.table();
			const key = entry => `${entry.pid} ${table.get(entry.pid)?.started}`;
			const fresh = listening.filter(entry => !this.cwds.has(key(entry))).map(entry => entry.pid);
			const found = await this.system.cwds(fresh);
			const known = new Map();
			const cwds = new Map();
			for (const entry of listening) {
				const cwd = this.cwds.get(key(entry)) ?? found.get(entry.pid);
				if (cwd) {
					known.set(key(entry), cwd);
					cwds.set(entry.pid, cwd);
				}
			}
			this.cwds = known;
			const [places, containers, terminals] = await Promise.all([this.readPlaces(), this.readContainers(), this.terminals()]);
			const rows = buildRows({ listening, table, cwds, containers }, { self: this.self, uid: this.uid, home: this.home, places, terminals });
			const names = new Map();
			for (const row of rows) {
				if (row.group === 'other' && row.root) {
					names.set(row.root, this.names.get(row.root) ?? (await projectName(row.root, this.home)));
					row.folder = plain(names.get(row.root));
				}
			}
			this.names = names;
			this.duration = Date.now() - started;
			const result = { rows, hidden };
			this.onRows(result);
			return result;
		} catch (error) {
			this.duration = Date.now() - started;
			this.onRows({ error });
			throw error;
		}
	}

	/** The workspace folders and every worktree of their repositories, read again every half a minute. */
	async readPlaces() {
		const folders = this.folders();
		const key = `${this.trusted()} ${folders.join('\n')}`;
		if (this.places.key === key && Date.now() - this.places.at < 30_000) {
			return this.places.value;
		}
		const value = [];
		for (const folder of folders) {
			const path = await real(folder);
			let worktrees = [];
			if (this.trusted()) {
				const text = await this.exec('git', [...GIT_SAFE, '-C', path, 'worktree', 'list', '--porcelain'], { timeout: 3000, env: GIT_ENV }).catch(() => '');
				worktrees = await Promise.all(parseWorktrees(text).map(async tree => ({ ...tree, path: await real(tree.path) })));
			}
			const repository = worktrees[0]?.path ?? path;
			value.push({ path, here: true, repository, branch: '' });
			value.push(...worktrees.filter(tree => !(path === tree.path || path.startsWith(`${tree.path}/`))).map(tree => ({ ...tree, here: false, repository })));
		}
		this.places = { at: Date.now(), key, value };
		return value;
	}

	/** Containers are read at most every ten seconds, and left alone for a minute after docker fails or is slow. */
	async readContainers() {
		if (Date.now() < this.containers.after) {
			return this.containers.value;
		}
		try {
			const value = parseDocker(await this.exec(this.docker, ['ps', '--no-trunc', '--format', DOCKER_FORMAT], { timeout: 1500 }));
			this.containers = { after: Date.now() + 10_000, value };
		} catch (error) {
			// An app started from the Dock has a short PATH.
			const next = error.code === 'ENOENT' && ['docker', '/usr/local/bin/docker', '/opt/homebrew/bin/docker'];
			const fallback = next && next[next.indexOf(this.docker) + 1];
			if (fallback) {
				this.docker = fallback;
				return this.readContainers();
			}
			this.containers = { after: Date.now() + 60_000, value: [] };
		}
		return this.containers.value;
	}

	dispose() {
		this.setActive(false);
	}
}

module.exports = { Scanner, delayAfter, projectName };
