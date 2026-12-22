'use strict';
const fs = require('fs');
const path = require('path');
const { git, run } = require('../../agent-workspace/lib/git');
const { defaultBranch, mergedInto } = require('./merged');
const { workingDirectories } = require('./processes');

const RECENT_MS = 60 * 60 * 1000;

const real = async file => fs.promises.realpath(file).catch(() => path.resolve(file));

function inside(child, parent) {
	const relative = path.relative(parent, child);
	return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** The records of `git worktree list --porcelain -z`; the first is the main worktree. */
function parseList(text) {
	const records = [];
	let record;
	for (const field of text.split('\0')) {
		const space = field.indexOf(' ');
		const key = space < 0 ? field : field.slice(0, space);
		const value = space < 0 ? '' : field.slice(space + 1);
		if (key === 'worktree') {
			records.push((record = { path: value, main: records.length === 0 }));
		} else if (!record) {
			continue;
		} else if (key === 'HEAD') {
			record.head = value;
		} else if (key === 'branch') {
			record.branch = value.replace(/^refs\/heads\//, '');
		} else if (key === 'detached' || key === 'bare') {
			record[key] = true;
		} else if (key === 'locked') {
			record.locked = true;
			record.lockReason = value;
		} else if (key === 'prunable') {
			record.prunable = value || true;
		}
	}
	return records;
}

/** The repository that holds `folder`, or undefined. */
async function findRepository(folder, options) {
	const found = await run(folder, ['rev-parse', '--show-toplevel', '--git-common-dir'], options).catch(() => undefined);
	if (!found || found.code !== 0) {
		return undefined;
	}
	const [top, common] = found.stdout.split('\n');
	return { root: await real(top), commonDir: await real(path.resolve(folder, common)) };
}

/** The changed, staged and untracked paths of `status --porcelain=v2 -z`. */
function parseStatus(text) {
	const paths = [];
	const fields = text.split('\0');
	for (let i = 0; i < fields.length; i++) {
		const field = fields[i];
		const kind = field[0];
		if (kind === '1' || kind === 'u') {
			paths.push(field.split(' ').slice(kind === '1' ? 8 : 10).join(' '));
		} else if (kind === '2') {
			paths.push(field.split(' ').slice(9).join(' '));
			i++;
		} else if (kind === '?') {
			paths.push(field.slice(2));
		}
	}
	return paths;
}

async function modified(file) {
	try {
		return (await fs.promises.lstat(file)).mtimeMs;
	} catch {
		return 0;
	}
}

/** Whether Git would refuse to remove the worktree for the submodules checked out in it. */
async function hasSubmodules(worktree, gitDir, options) {
	if ((await fs.promises.readdir(path.join(gitDir, 'modules')).catch(() => [])).length) {
		return true;
	}
	if (!fs.existsSync(path.join(worktree, '.gitmodules'))) {
		return false;
	}
	const index = await git(worktree, ['ls-files', '-s', '-z'], { ...options, maxBuffer: 64 * 1024 * 1024 });
	return index.split('\0').some(entry => entry.startsWith('160000 ') && fs.existsSync(path.join(worktree, entry.slice(entry.indexOf('\t') + 1), '.git')));
}

/** The group of a worktree and why it is there, worst news first. */
function classify(item, now) {
	if (item.missing) {
		return { group: 'missing', reasons: [item.locked ? 'locked' : 'folder is gone'] };
	}
	if (item.error) {
		return { group: 'inUse', reasons: ['cannot be read'] };
	}
	const unsaved = [];
	if (item.changed) {
		unsaved.push(`${item.changed} changed`);
	}
	if (item.unpushed && !item.merged) {
		unsaved.push(`${item.unpushed} not pushed`);
	}
	if (unsaved.length) {
		return { group: 'unsaved', reasons: unsaved };
	}
	const busy = [];
	if (item.main) {
		busy.push('main worktree');
	}
	if (item.current) {
		busy.push('open here');
	}
	if (item.locked) {
		busy.push('locked');
	}
	if (item.processes.length) {
		busy.push(`used by ${[...new Set(item.processes.map(entry => entry.command))].slice(0, 2).join(', ')}`);
	}
	if (now - item.activity < RECENT_MS) {
		busy.push('changed within the hour');
	}
	if (item.submodules) {
		busy.push('has submodules');
	}
	if (item.holds) {
		busy.push('holds another worktree');
	}
	if (busy.length) {
		return { group: 'inUse', reasons: busy };
	}
	return item.merged ? { group: 'ready', reasons: [] } : { group: 'notMerged', reasons: [] };
}

async function inspect(context, record) {
	const { repo, options, processes, folders, branch: target, records, now } = context;
	const item = { ...record, repo, path: record.path, defaultBranch: target.name, processes: [], changed: 0, changedPaths: [], activity: 0 };
	const location = await real(record.path);
	item.missing = Boolean(record.prunable) || !fs.existsSync(record.path);
	item.current = folders.some(folder => inside(folder, location));
	item.holds = records.some(other => other !== record && inside(path.resolve(other.path), path.resolve(record.path)));
	const unborn = !record.head || /^0+$/.test(record.head);
	try {
		if (!unborn) {
			const [time, short, subject] = (await git(repo.root, ['log', '-1', '--no-show-signature', '--no-ext-diff', '--no-textconv', '--format=%ct%x00%h%x00%s', record.head, '--'], options)).replace(/\n$/, '').split('\0');
			item.lastCommit = { time: Number(time) * 1000, short, subject };
			const base = target.bases[0];
			if (base) {
				const [behind, ahead] = (await git(repo.root, ['rev-list', '--left-right', '--count', `${base.ref}...${record.head}`], options)).split(/\s+/).map(Number);
				Object.assign(item, { base, ahead, behind });
			}
			item.merged = await mergedInto(repo.root, record.head, target.bases, options);
			item.unpushed = Number(await git(repo.root, ['rev-list', '--count', record.head, '--not', '--remotes', ...target.bases.map(one => one.ref)], options));
		}
		if (!item.missing) {
			const status = await git(record.path, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignore-submodules=none'], options);
			item.changedPaths = parseStatus(status);
			item.changed = item.changedPaths.length;
			const gitDir = (await git(record.path, ['rev-parse', '--absolute-git-dir'], options)).replace(/\n$/, '');
			const files = [record.path, ...['HEAD', 'index', 'logs/HEAD'].map(name => path.join(gitDir, name)), ...item.changedPaths.slice(0, 200).map(name => path.join(record.path, name))];
			item.activity = Math.max(...(await Promise.all(files.map(modified))));
			item.submodules = await hasSubmodules(record.path, gitDir, options);
			item.processes = (processes ?? []).filter(entry => inside(entry.cwd, location));
		}
	} catch (error) {
		if (options.signal?.aborted) {
			throw error;
		}
		item.error = error.message;
	}
	return Object.assign(item, classify(item, now));
}

/**
 * Every worktree of the repositories of `folders`, inspected. `only` limits the work to one path, for the check right
 * before an action.
 */
async function scan(folders, { signal, only, now = Date.now(), processes = workingDirectories } = {}) {
	const options = { signal };
	const realFolders = await Promise.all(folders.map(real));
	const repos = new Map();
	for (const folder of realFolders) {
		const repo = await findRepository(folder, options);
		if (repo && !repos.has(repo.commonDir)) {
			repos.set(repo.commonDir, repo);
		}
	}
	// Read before git runs in any worktree.
	const running = repos.size ? await processes() : [];
	const items = [];
	for (const repo of repos.values()) {
		const records = parseList(await git(repo.root, ['worktree', 'list', '--porcelain', '-z'], options)).filter(record => !record.bare);
		const context = { repo, options, processes: running, folders: realFolders, branch: await defaultBranch(repo.root, options), records, now };
		const queue = records.filter(record => !only || record.path === only);
		const results = new Array(queue.length);
		let next = 0;
		const worker = async () => {
			while (next < queue.length) {
				signal?.throwIfAborted();
				const index = next++;
				results[index] = await inspect(context, queue[index]);
				results[index].processesUnknown = running === null;
			}
		};
		await Promise.all([worker(), worker(), worker(), worker()]);
		items.push(...results);
	}
	return { repos: [...repos.values()], items };
}

module.exports = { scan, classify, parseList, parseStatus, findRepository, inside, RECENT_MS };
