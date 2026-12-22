'use strict';
// Read-only git: no shell, bounded output, nothing the repository configures is run.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const HARDENED = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit', '-c', 'core.quotepath=false'];

function usable(file) {
	try {
		if (!path.isAbsolute(file) || !fs.statSync(file).isFile()) {
			return false;
		}
		fs.accessSync(file, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** The first of the `git.path` setting and the absolute PATH entries; a name alone could run a program of the folder. */
function findGit(setting, searchPath = process.env.PATH ?? '', name = process.platform === 'win32' ? 'git.exe' : 'git') {
	const fromPath = searchPath.split(path.delimiter).filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, name));
	return [...[setting ?? []].flat().filter(file => typeof file === 'string'), ...fromPath].find(usable);
}

function gitIn(cwd, { program = findGit(), signal } = {}) {
	const env = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' };
	for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE']) {
		delete env[name];
	}
	return (args, { maxBuffer = 16 * 1024 * 1024, input } = {}) => new Promise((resolve, reject) => {
		if (!program) {
			reject(new Error('Git was not found.'));
			return;
		}
		const child = childProcess.execFile(program, [...HARDENED, ...args], { cwd, env, signal, maxBuffer, timeout: 30_000, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout));
		child.stdin.on('error', () => {});
		child.stdin.end(input);
	});
}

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
		const parts = nul(await git(['diff', '--name-status', '-z', '-M', '--relative', '--no-ext-diff', '--no-textconv', base, '--']));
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

module.exports = { findGit, gitIn, mergeBase, changedFiles, listFiles };
