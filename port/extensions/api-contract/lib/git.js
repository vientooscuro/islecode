'use strict';
// The description as it was at the merge base. Read-only git, without hooks, filters or a prompt.
const { execFile } = require('node:child_process');

const BASE = ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit'];
const environment = () => ({ ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' });

function git(cwd, args, signal) {
	return new Promise((resolve, reject) => {
		execFile('git', [...BASE, ...args], { cwd, env: environment(), signal, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout));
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

module.exports = { baseOf, show };
