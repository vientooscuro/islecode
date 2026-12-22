'use strict';
// Read-only git questions, each with a timeout and bounded output. A failure answers "unknown".

const { execFile } = require('node:child_process');

// The repository's own configuration must not run anything, fetch or prompt.
const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit'];
const ENV = { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

function git(cwd, args, signal) {
	return new Promise(resolve => {
		execFile('git', [...SAFE, ...args], { cwd, signal, timeout: 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: { ...process.env, ...ENV } },
			(error, stdout) => resolve(error ? undefined : stdout));
	});
}

async function defaultBranch(cwd, signal) {
	const head = (await git(cwd, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], signal))?.trim();
	for (const ref of [head, 'origin/main', 'origin/master', 'main', 'master']) {
		if (ref && await git(cwd, ['rev-parse', '-q', '--verify', `${ref}^{commit}`], signal) !== undefined) return ref;
	}
	return undefined;
}

/** The committed text of `path`, relative to `cwd`; undefined when the ref does not have it. */
const show = (cwd, ref, path, signal) => git(cwd, ['show', '--no-textconv', `${ref}:./${path}`], signal);

/** The names directly inside `cwd` on `ref`. */
async function list(cwd, ref, signal) {
	const out = await git(cwd, ['ls-tree', '-z', '--name-only', ref], signal);
	return out ? out.split('\0').filter(Boolean) : [];
}

async function branches(cwd, signal) {
	const out = await git(cwd, ['for-each-ref', '--sort=-committerdate', '--count=20', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'], signal);
	return out ? out.split('\n').filter(name => name && !name.endsWith('/HEAD') && name !== 'origin') : [];
}

/** Files under `cwd` that differ from `ref` or are untracked, relative to `cwd`. */
async function changed(cwd, ref, signal) {
	const [diff, untracked] = await Promise.all([
		ref ? git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '-z', '--name-only', '--relative', '--diff-filter=AMR', ref, '--', '*.sql'], signal) : '',
		git(cwd, ['ls-files', '-z', '--others', '--exclude-standard', '--', '*.sql'], signal),
	]);
	if (diff === undefined || untracked === undefined) return undefined;
	return [...new Set([...diff.split('\0'), ...untracked.split('\0')].filter(Boolean))];
}

module.exports = { git, defaultBranch, show, list, branches, changed };
