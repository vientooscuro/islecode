'use strict';
// The hardened git of port/extensions/worktrees: a repository's own configuration must not run programs.
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const HARDENED = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit', '-c', 'core.quotePath=false'];

let configured = [];
let resolved;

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

function configure(setting) {
	configured = setting;
	resolved = undefined;
}

/** The first of the `git.path` setting and the absolute PATH entries; a name alone could run a program of the folder. */
function executable() {
	const name = process.platform === 'win32' ? 'git.exe' : 'git';
	const fromPath = (process.env.PATH ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, name));
	resolved ??= [...[configured ?? []].flat().filter(file => typeof file === 'string'), ...fromPath].find(usable);
	if (!resolved) {
		throw Object.assign(new Error('Git was not found.'), { code: 'ENOENT' });
	}
	return resolved;
}

/** The exit code and output of git; rejects only when git did not run to an end. */
function run(cwd, args, { signal, input, timeout = 30_000, maxBuffer = 8 * 1024 * 1024 } = {}) {
	const env = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' };
	for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE']) {
		delete env[name];
	}
	if (process.platform === 'win32') {
		env.NoDefaultCurrentDirectoryInExePath = '1';
	}
	return new Promise((resolve, reject) => {
		const child = childProcess.execFile(executable(), [...HARDENED, ...args], { cwd, signal, timeout, maxBuffer, env, windowsHide: true }, (error, stdout, stderr) => {
			if (!error) {
				resolve({ code: 0, stdout, stderr });
			} else if (typeof error.code === 'number') {
				resolve({ code: error.code, stdout, stderr });
			} else {
				reject(error);
			}
		});
		if (input !== undefined) {
			child.stdin.on('error', () => {});
			child.stdin.end(input);
		}
	});
}

/** The output of a git command that has to succeed. */
async function git(cwd, args, options) {
	const { code, stdout, stderr } = await run(cwd, args, options);
	if (code !== 0) {
		throw new Error(stderr.trim() || `git ${args[0]} exited ${code}`);
	}
	return stdout;
}

module.exports = { git, run, configure };
