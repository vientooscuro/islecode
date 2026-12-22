'use strict';
const fs = require('fs');
const path = require('path');
const { run } = require('../../agent-workspace/lib/git');

const BUILD_FOLDERS = new Set(['target', 'node_modules', '.build', 'build', 'dist', 'DerivedData']);
const PARALLEL = 32;
// Clones that a package manager makes and can make again.
const CHECKOUTS = /(^|\/)(node_modules|_deps|\.build\/(checkouts|repositories)|SourcePackages\/(checkouts|repositories))(\/|$)/;

const allocated = stat => (stat.blocks === undefined ? stat.size : stat.blocks * 512);

const inCheckouts = (worktree, dir) => CHECKOUTS.test(path.relative(worktree, dir).split(path.sep).join('/'));

/** Whether a folder with these entries is a Git repository, bare or not. */
const isRepository = names => names.includes('.git') || (names.includes('HEAD') && names.includes('objects') && names.includes('refs'));

/**
 * The allocated bytes under `root`, links not followed, and those of each topmost folder with a build output name,
 * with the repositories found in those. `skip` holds folders that are not part of this worktree.
 */
async function measure(root, { signal, skip = new Set() } = {}) {
	let total = 0;
	const folders = new Map();
	const repositories = [];
	const linked = new Set();
	const queue = [{ dir: root, build: undefined }];
	const visit = async ({ dir, build }) => {
		let names;
		try {
			names = await fs.promises.readdir(dir);
		} catch {
			return;
		}
		if (build && path.basename(dir) !== '.git' && isRepository(names) && !inCheckouts(root, dir)) {
			repositories.push({ folder: build, dir });
		}
		for (let at = 0; at < names.length; at += PARALLEL) {
			signal?.throwIfAborted();
			await Promise.all(names.slice(at, at + PARALLEL).map(async name => {
				const file = path.join(dir, name);
				let stat;
				try {
					stat = await fs.promises.lstat(file);
				} catch {
					return;
				}
				if (stat.nlink > 1 && !stat.isDirectory()) {
					const key = `${stat.dev}:${stat.ino}`;
					if (linked.has(key)) {
						return;
					}
					linked.add(key);
				}
				let owner = build;
				if (stat.isDirectory()) {
					if (skip.has(file)) {
						return;
					}
					if (!owner && BUILD_FOLDERS.has(name)) {
						owner = file;
						folders.set(file, 0);
					}
					queue.push({ dir: file, build: owner });
				}
				const bytes = allocated(stat);
				total += bytes;
				if (owner) {
					folders.set(owner, folders.get(owner) + bytes);
				}
			}));
		}
	};
	while (queue.length) {
		signal?.throwIfAborted();
		await visit(queue.pop());
	}
	return { total, folders, repositories };
}

/** The folders of `candidates` that Git ignores and that hold no tracked file. */
async function ignoredOnly(worktree, candidates, { signal } = {}) {
	if (!candidates.length) {
		return [];
	}
	const relative = candidates.map(folder => path.relative(worktree, folder).split(path.sep).join('/'));
	const checked = await run(worktree, ['check-ignore', '-z', '--stdin'], { signal, input: relative.map(name => `${name}/\0`).join('') });
	if (checked.code > 1) {
		throw new Error(checked.stderr.trim());
	}
	const ignored = new Set(checked.stdout.split('\0').map(name => name.replace(/\/$/, '')));
	const result = [];
	for (let i = 0; i < candidates.length; i++) {
		if (!ignored.has(relative[i])) {
			continue;
		}
		const tracked = await run(worktree, ['ls-files', '-z', '--', `:(literal)${relative[i]}`], { signal });
		if (tracked.code === 0 && !tracked.stdout) {
			result.push(candidates[i]);
		}
	}
	return result;
}

/** The size of a worktree, of the build output in it, and the repositories that output holds. */
async function sizeOf(worktree, options) {
	const { total, folders, repositories } = await measure(worktree, options);
	const ignored = await ignoredOnly(worktree, [...folders.keys()], options);
	return {
		total,
		build: ignored.reduce((sum, folder) => sum + folders.get(folder), 0),
		repositories: repositories.filter(found => ignored.includes(found.folder)).map(found => path.relative(worktree, found.dir)).sort(),
	};
}

module.exports = { measure, sizeOf, ignoredOnly, inCheckouts, isRepository, BUILD_FOLDERS };
