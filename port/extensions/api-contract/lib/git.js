'use strict';
// The description as it was at the merge base. Read-only git, without hooks, filters or a prompt.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const BASE = ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit'];
function environment() {
	const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };
	for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE']) {
		delete env[name];
	}
	if (process.platform === 'win32') {
		env.NoDefaultCurrentDirectoryInExePath = '1';
	}
	return env;
}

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

let configured;
let resolved;

function configure(setting) {
	if (String(setting) !== String(configured)) {
		configured = setting;
		resolved = undefined;
	}
}

function git(cwd, args, signal) {
	return new Promise((resolve, reject) => {
		resolved ??= findGit(configured);
		if (!resolved) {
			throw new Error('Git was not found.');
		}
		execFile(resolved, [...BASE, ...args], { cwd, env: environment(), signal, timeout: 15_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout));
	});
}

const quiet = promise => promise.then(out => out.trim(), () => '');

/** `{ root, base, label }` for a folder of a repository with a commit, else nothing. */
async function baseOf(folder, branch, signal) {
	const root = await quiet(git(folder, ['rev-parse', '--show-toplevel'], signal));
	const head = root && await quiet(git(root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'], signal));
	if (!head) {
		return;
	}
	const remoteHead = await quiet(git(root, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], signal));
	for (const name of [branch, remoteHead, 'origin/main', 'origin/master', 'main', 'master']) {
		if (name && !name.startsWith('-')) {
			const base = await quiet(git(root, ['merge-base', 'HEAD', name], signal));
			if (base) {
				return { root, base, label: `the merge base with ${name} (${base.slice(0, 8)})` };
			}
		}
	}
	return { root, base: head, label: 'HEAD' };
}

/** The content of a file at a commit, or nothing. */
const show = (root, base, file, signal) => git(root, ['cat-file', 'blob', `${base}:${file}`], signal).catch(() => undefined);

/** The json and yaml files under `folder` that differ from the commit, relative to it. */
async function changed(folder, base, signal) {
	// Plumbing that only compares file times: a content comparison would run the clean filters of the repository's config.
	const out = await git(folder, ['diff-index', '--name-only', '-z', '--relative', '--no-renames', '--ignore-submodules=all', '--diff-filter=M', base, '--', '*.yaml', '*.yml', '*.json'], signal);
	return out.split('\0').filter(Boolean);
}

module.exports = { baseOf, show, changed, configure, findGit };
