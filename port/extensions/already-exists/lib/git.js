'use strict';
// Read-only git: no shell, bounded output, nothing the repository configures is run.
const hardened = require('../../agent-workspace/lib/git');

/** git in one folder: `(args, options)` gives its output. */
const gitIn = (cwd, { signal } = {}) => (args, options) => hardened.git(cwd, args, { maxBuffer: 16 * 1024 * 1024, ...options, signal });

const nul = text => text.split('\0').filter(Boolean);
const quiet = promise => promise.then(out => out.trim(), () => '');

/** The merge base with the default branch, HEAD when there is none, and '' before the first commit. */
async function mergeBase(git) {
	const head = await quiet(git(['rev-parse', '--verify', '-q', 'HEAD']));
	const remote = await quiet(git(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']));
	for (const branch of [remote, 'main', 'master']) {
		const base = branch && head && await quiet(git(['merge-base', 'HEAD', branch]));
		if (base) {
			return base;
		}
	}
	return head;
}

/** The files the change touches below the folder, as `path -> path in the base` (undefined for a new one). */
async function changedFiles(git, base) {
	const changed = new Map();
	if (base) {
		const parts = nul(await git(['diff', '--name-status', '-z', '-M', '--relative', '--ignore-submodules=dirty', base, '--']));
		for (let i = 0; i < parts.length;) {
			const status = parts[i++][0];
			const from = parts[i++];
			if (status === 'R' || status === 'C') {
				changed.set(parts[i++], from);
			} else if (status !== 'D') {
				changed.set(from, status === 'A' ? undefined : from);
			}
		}
	}
	for (const file of nul(await git(['ls-files', '-z', '-o', '--exclude-standard']))) {
		changed.set(file, undefined);
	}
	return changed;
}

/** The files of the folder git does not ignore. */
async function listFiles(git) {
	return nul(await git(['ls-files', '-z', '-c', '-o', '--exclude-standard'], { maxBuffer: 64 * 1024 * 1024 }));
}

module.exports = { gitIn, mergeBase, changedFiles, listFiles };
