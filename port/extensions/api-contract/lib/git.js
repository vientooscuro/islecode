'use strict';
// The description as it was at the merge base. Read-only git, without hooks, filters or a prompt.
const hardened = require('../../agent-workspace/lib/git');

const git = (cwd, args, signal) => hardened.git(cwd, args, { signal, timeout: 15_000 });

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

module.exports = { baseOf, show, changed, configure: hardened.configure };
