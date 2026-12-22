'use strict';
// The plans of a folder, with what git and the other worktrees say about them.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parse, nextTask } = require('./parse');
const { group } = require('./status');
const { excluder } = require('./glob');
const { locate, read, LIMIT } = require('./read');
const git = require('./git');

const MAX_FILES = 2000;
const MAX_PLANS = 500;
const MAX_WORKTREES = 8;
const LIKELY = /(^|\/)(plans?|specs?|\.claude)\/|(^|\/)(plan|todo|tasks)[^/]*$/i;

const blobId = (buffer, like) => crypto.createHash(like.length === 64 ? 'sha256' : 'sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex');

/** Parsed files, kept while their time and size stand. */
class Cache {
	entries = new Map();

	async get(found) {
		const key = `${found.stat.mtimeMs}:${found.stat.size}`;
		const cached = this.entries.get(found.file);
		if (cached?.key === key) {
			return cached;
		}
		const buffer = await read(found.file);
		if (!buffer) {
			return undefined;
		}
		const plan = parse(buffer.toString('utf8'));
		// Only plans keep their bytes' hashes; other files keep the fact that they are none.
		const entry = plan.total
			? { key, plan, sha1: blobId(buffer, ''), sha256: blobId(buffer, '0'.repeat(64)) }
			: { key };
		this.entries.set(found.file, entry);
		return entry;
	}
}

async function mapLimit(items, run, limit = 16) {
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			await run(items[next++]);
		}
	}));
}

/**
 * `listFiles()` lists the Markdown of a folder that is no repository; `overlay(file)` is the unsaved text of an open
 * plan, or nothing.
 */
async function scan(folder, { cache = new Cache(), exclude, listFiles = async () => [], overlay = () => undefined, now = Date.now(), signal, trusted = false } = {}) {
	let root;
	try {
		root = await fs.promises.realpath(folder);
	} catch {
		return { plans: [], omitted: 0 };
	}
	const options = { signal };
	const tracked = await git.markdownFiles(root, options);
	const excluded = excluder(exclude);
	const listed = (tracked ?? (await listFiles())).filter(file => !excluded(file) && !file.split('/').includes('node_modules'));
	// The likely plans first, so the cap does not lose them among other documents.
	listed.sort((a, b) => LIKELY.test(b) - LIKELY.test(a) || (a < b ? -1 : 1));
	const plans = [];
	await mapLimit(listed.slice(0, MAX_FILES), async rel => {
		const found = !signal?.aborted && (await locate(root, rel));
		if (!found || !found.stat.isFile() || found.stat.size > LIMIT) {
			return;
		}
		const unsaved = overlay(path.join(folder, rel));
		const entry = unsaved === undefined ? await cache.get(found) : undefined;
		const parsed = unsaved === undefined ? entry?.plan : parse(unsaved);
		if (parsed?.total && plans.length < MAX_PLANS) {
			plans.push({ ...parsed, rel, root: folder, mtime: unsaved === undefined ? found.stat.mtimeMs : now, ids: unsaved === undefined ? entry : undefined });
		}
	});

	const names = plans.map(plan => plan.rel);
	const history = tracked && names.length ? await git.history(root, names, options) : new Map();
	const index = tracked && names.length ? await git.indexed(root, names, options) : new Map();
	for (const plan of plans) {
		const committed = history.get(plan.rel);
		const oid = index.get(plan.rel);
		// A checkout renews the file time, so an unchanged file is as old as its last commit.
		const clean = committed && oid && plan.ids && plan.ids[oid.length === 64 ? 'sha256' : 'sha1'] === oid;
		plan.touched = clean ? committed.time : plan.mtime;
		plan.group = group(plan, plan.touched, now);
		plan.next = nextTask(plan);
		plan.title ??= path.posix.basename(plan.rel);
		plan.added = committed?.added;
		delete plan.ids;
	}
	plans.sort((a, b) => b.touched - a.touched || (a.rel < b.rel ? -1 : 1));

	await named(root, plans, tracked !== undefined, options);
	if (tracked !== undefined && plans.length) {
		await evidence(root, plans, options);
		if (trusted) {
			await elsewhere(root, plans, cache, options);
		}
		// Ticked in another worktree means someone is on it.
		for (const plan of plans) {
			if (plan.elsewhere && plan.group === 'notStarted') {
				plan.group = 'progress';
			}
		}
	}
	return { plans, omitted: Math.max(0, listed.length - MAX_FILES), root };
}

/** Puts on each task the named files and commits that exist. */
async function named(root, plans, repository, options) {
	const shas = [...new Set(plans.flatMap(plan => plan.tasks.flatMap(task => task.commits)))].slice(0, 200);
	const commits = repository ? await git.commitsOf(root, shas, options) : new Map();
	const known = new Map();
	let lookups = 2000;
	const exists = async (plan, file) => {
		for (const rel of [file, path.posix.join(path.posix.dirname(plan.rel), file)]) {
			if (!known.has(rel) && lookups-- > 0) {
				known.set(rel, (await locate(root, rel))?.stat.isFile() ?? false);
			}
			if (known.get(rel)) {
				return rel;
			}
		}
		return undefined;
	};
	for (const plan of plans) {
		for (const task of plan.tasks) {
			task.shown = { files: [], commits: task.commits.filter(sha => commits.has(sha)).map(sha => ({ sha, subject: commits.get(sha) })) };
			for (const file of task.files) {
				const rel = await exists(plan, file);
				if (rel) {
					task.shown.files.push(rel);
				}
			}
		}
	}
}

/** An open task is maybe done when every file it names was created or changed after the plan was added. */
async function evidence(root, plans, options) {
	let budget = 50;
	for (const plan of plans) {
		const open = plan.tasks.filter(task => !task.checked && task.files.length && task.shown.files.length === task.files.length);
		if (!plan.added || !open.length || plan.group === 'done' || budget-- <= 0) {
			continue;
		}
		const files = [...new Set(open.flatMap(task => task.shown.files))].filter(file => file !== plan.rel);
		const changed = files.length ? await git.changedSince(root, plan.added, files, options) : new Map();
		for (const task of open) {
			if (task.shown.files.every(file => changed.has(file))) {
				const commits = new Map(task.shown.files.flatMap(file => changed.get(file)).map(commit => [commit.sha, commit]));
				task.evidence = [...commits.values()].slice(0, 5);
			}
		}
	}
}

/** UNC and device paths, and anything not absolute. */
function remote(file) {
	return !path.isAbsolute(file) || /^[\\/]{2}/.test(file) || /^\/(dev|proc)(\/|$)/.test(file)
		|| (process.platform === 'win32' && file.split(/[\\/]/).some(part => /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)));
}

/** Whether the folder's `.git` leads back to this repository; the list alone can name any folder. */
async function belongs(dir, common) {
	try {
		const dot = path.join(dir, '.git');
		const stat = await fs.promises.lstat(dot);
		if (stat.isDirectory()) {
			return (await fs.promises.realpath(dot)) === common;
		}
		const text = stat.isFile() && stat.size < 4096 ? (await read(dot))?.toString('utf8') : undefined;
		if (!text?.startsWith('gitdir: ')) {
			return false;
		}
		const target = text.slice(8).trim();
		const gitdir = path.resolve(dir, target);
		if (/^[\\/]{2}/.test(target) || remote(gitdir)) {
			return false;
		}
		const real = await fs.promises.realpath(gitdir);
		return real === common || path.dirname(real) === path.join(common, 'worktrees');
	} catch {
		return false;
	}
}

/** The worktree where the most boxes of a plan are ticked, when that is more than here. */
async function elsewhere(root, plans, cache, options) {
	const { top, prefix, common, list } = await git.otherWorktrees(root, options);
	if (!common) {
		return;
	}
	const [here, shared] = await Promise.all([fs.promises.realpath(top), fs.promises.realpath(common)]);
	let others = 0;
	for (const worktree of list) {
		// Before any file system call: opening such a path can reach the network or a device.
		if (remote(worktree.path)) {
			continue;
		}
		let dir;
		try {
			dir = await fs.promises.realpath(worktree.path);
		} catch {
			continue;
		}
		if (dir === here || others++ >= MAX_WORKTREES || !(await belongs(dir, shared))) {
			continue;
		}
		await mapLimit(plans.slice(0, 200), async plan => {
			const found = !options.signal?.aborted && (await locate(dir, prefix + plan.rel));
			if (!found || !found.stat.isFile() || found.stat.size > LIMIT) {
				return;
			}
			const other = (await cache.get(found))?.plan;
			if (other && other.done > (plan.elsewhere?.done ?? plan.done)) {
				plan.elsewhere = { done: other.done, total: other.total, branch: worktree.branch ?? path.basename(dir) };
			}
		});
	}
}

module.exports = { scan, Cache, remote };
