'use strict';
// Every destructive step: each one reads the state again and uses Git without force.
const fs = require('fs');
const path = require('path');
const { git, run } = require('./git');
const { scan } = require('./worktrees');
const { BUILD_FOLDERS, ignoredOnly } = require('./size');

const KEEP = /^(\.env(\..+)?|.+\.local(\.[^.]+)?|.+\.(sqlite3?|db|key|pem|p12|keystore))$/i;
const WALK_LIMIT = 5000;
// Clones that a package manager makes and can make again.
const CHECKOUTS = /(^|\/)(node_modules|_deps|\.build\/(checkouts|repositories)|SourcePackages\/(checkouts|repositories))(\/|$)/;

/** Ignored files a removal would lose that are likely not reproducible, as paths relative to the worktree. */
async function keepers(worktree) {
	const listed = await git(worktree, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { maxBuffer: 32 * 1024 * 1024 });
	const found = [];
	let budget = WALK_LIMIT;
	const look = async (relative, directory) => {
		const name = path.posix.basename(relative);
		if (!directory) {
			if (KEEP.test(name)) {
				found.push(relative);
			}
			return;
		}
		if (BUILD_FOLDERS.has(name)) {
			return;
		}
		const entries = await fs.promises.readdir(path.join(worktree, relative), { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (entry.name === '.git') {
				found.push(`${relative}/ (a Git repository)`);
			} else if (budget-- > 0) {
				await look(`${relative}/${entry.name}`, entry.isDirectory());
			}
		}
	};
	for (const entry of listed.split('\0').filter(Boolean)) {
		await look(entry.replace(/\/$/, ''), entry.endsWith('/'));
	}
	if (budget < 0) {
		found.push('(more ignored files were not checked)');
	}
	return found;
}

/** Whether the repository at `dir` holds something no remote has; one that cannot be read counts. */
async function unsaved(dir, gitDir, options) {
	const at = [`--git-dir=${gitDir}`, ...(gitDir === dir ? [] : [`--work-tree=${dir}`])];
	try {
		if (gitDir !== dir && await git(dir, [...at, 'status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none'], options)) {
			return true;
		}
		return Number(await git(dir, [...at, 'rev-list', '--count', '--all', '--not', '--remotes'], options)) > 0;
	} catch (error) {
		if (options?.signal?.aborted) {
			throw error;
		}
		return true;
	}
}

/** Throws, naming them, when `folders` hold repositories with work that exists nowhere else. */
async function assertNoWork(worktree, folders, options) {
	const found = [];
	const queue = [...folders];
	while (queue.length) {
		options?.signal?.throwIfAborted();
		const dir = queue.pop();
		const relative = path.relative(worktree, dir).split(path.sep).join('/');
		if (CHECKOUTS.test(relative)) {
			continue;
		}
		const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
		const names = new Set(entries.map(entry => entry.name));
		const gitDir = names.has('.git') ? path.join(dir, '.git') : names.has('HEAD') && names.has('objects') && names.has('refs') ? dir : undefined;
		if (gitDir && await unsaved(dir, gitDir, options)) {
			found.push(relative);
		}
		if (gitDir !== dir) {
			queue.push(...entries.filter(entry => entry.isDirectory() && entry.name !== '.git').map(entry => path.join(dir, entry.name)));
		}
	}
	if (found.length) {
		throw new Error(`Repositories with uncommitted or unpushed work: ${found.sort().join(', ')}`);
	}
}

/** The fresh state of one worktree. */
async function recheck(item, folders, options) {
	const { items } = await scan(folders, { ...options, only: item.path });
	const fresh = items.find(other => other.path === item.path);
	if (!fresh) {
		throw new Error('It is no longer a worktree of this repository.');
	}
	return fresh;
}

/** Throws unless the worktree can be removed now with nothing lost that Git tracks. */
async function removable(item, folders, options) {
	const fresh = await recheck(item, folders, options);
	if (fresh.group !== 'ready') {
		throw new Error(fresh.reasons.join(', ') || 'Its commits are not in the default branch.');
	}
	// Windows cannot list them, and refuses to delete a folder a process works in.
	if (fresh.processesUnknown && process.platform !== 'win32') {
		throw new Error('The running processes could not be read, so it may be in use.');
	}
	// Assume-unchanged files hide their edits from status and from git worktree remove.
	const index = await git(fresh.path, ['ls-files', '-v', '-z'], { maxBuffer: 64 * 1024 * 1024 });
	if (index.split('\0').some(entry => /^[a-z] /.test(entry))) {
		throw new Error('It has files marked assume-unchanged, whose edits Git does not report.');
	}
	await assertNoWork(fresh.path, await buildFolders(fresh.path));
	return fresh;
}

/** The branch that can go with its worktree. */
function removableBranch(item) {
	return item.branch && item.branch !== item.defaultBranch && item.merged ? item.branch : undefined;
}

/** `known` are the ignored files the person was told about; any other stops the removal. */
async function remove(item, folders, { deleteBranch, known = [] } = {}) {
	const fresh = await removable(item, folders);
	const unannounced = (await keepers(fresh.path)).find(file => !known.includes(file));
	if (unannounced) {
		throw new Error(`An ignored file appeared that was not listed: ${unannounced}`);
	}
	await git(fresh.repo.root, ['worktree', 'remove', '--', fresh.path], { locks: true, timeout: 300_000 });
	const branch = deleteBranch ? removableBranch(fresh) : undefined;
	if (branch) {
		// Deletes only while the branch is still at the commit that was checked.
		await git(fresh.repo.root, ['update-ref', '-d', `refs/heads/${branch}`, fresh.head], { locks: true });
		await run(fresh.repo.root, ['config', '--remove-section', `branch.${branch}`], { locks: true });
	}
	return { branch, head: fresh.head };
}

/** Commits of a missing worktree with a detached head that nothing else keeps. */
async function orphaned(item) {
	if (!item.detached) {
		return false;
	}
	const refs = await git(item.repo.root, ['for-each-ref', '--count=1', '--contains', item.head, 'refs/heads', 'refs/remotes', 'refs/tags']);
	return !refs;
}

async function prune(item) {
	if (fs.existsSync(item.path)) {
		throw new Error('Its folder exists again.');
	}
	await git(item.repo.root, ['worktree', 'remove', '--', item.path], { locks: true });
}

/** The ignored build output folders of a worktree, not looking into other worktrees or repositories' metadata. */
async function buildFolders(worktree, others = [], options) {
	const skip = new Set(others.map(other => path.resolve(other)));
	const found = [];
	const queue = [path.resolve(worktree)];
	while (queue.length) {
		options?.signal?.throwIfAborted();
		const dir = queue.pop();
		const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const file = path.join(dir, entry.name);
			if (!entry.isDirectory() || entry.name === '.git' || skip.has(file)) {
				continue;
			}
			if (!BUILD_FOLDERS.has(entry.name)) {
				// A nested repository has its own ignore rules.
				if (!fs.existsSync(path.join(file, '.git'))) {
					queue.push(file);
				}
			} else if (![...skip].some(other => other.startsWith(file + path.sep))) {
				found.push(file);
			}
		}
	}
	return ignoredOnly(worktree, found, options);
}

/** Deletes those of `folders` that still qualify, and returns them. */
async function deleteBuildOutput(worktree, folders, others) {
	const still = new Set(await buildFolders(worktree, others));
	const deleted = folders.filter(folder => still.has(folder));
	await assertNoWork(worktree, deleted);
	for (const folder of deleted) {
		await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 2 });
	}
	return deleted;
}

module.exports = { keepers, recheck, removable, removableBranch, remove, orphaned, prune, buildFolders, assertNoWork, deleteBuildOutput };
