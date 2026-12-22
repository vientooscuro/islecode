'use strict';
// The few facts the brief reads itself: the fork point, the numbers and the commits.
const hardened = require('../../agent-workspace/lib/git');

const COMMITS = 100;

/** `{root, base, ref, numbers, commits, total, uncommitted}`; `base` is the merge base with the default branch, else HEAD. */
async function repository(folder, { baseBranch, signal } = {}) {
	const git = (cwd, args) => hardened.git(cwd, args, { signal });
	const quiet = args => git(folder, args).then(out => out.trim(), () => '');
	const root = (await git(folder, ['rev-parse', '--show-toplevel'])).replace(/\n$/, '');
	const head = await quiet(['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
	if (!head) {
		throw new Error('The repository has no commit yet.');
	}
	let base = head;
	let ref;
	const remote = await quiet(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
	for (const name of [baseBranch, remote, 'origin/main', 'origin/master', 'main', 'master']) {
		const fork = name && !name.startsWith('-') && (await quiet(['merge-base', 'HEAD', name]));
		if (fork) {
			[base, ref] = [fork, name];
			break;
		}
	}
	const numbers = (await git(root, ['diff', '--numstat', '-z', '--no-renames', '--ignore-submodules=dirty', base, '--'])).split('\0').filter(Boolean).map(line => {
		const [added, removed, ...file] = line.split('\t');
		return { path: file.join('\t'), added: Number(added) || 0, removed: Number(removed) || 0 };
	});
	for (const file of (await git(root, ['ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter(Boolean)) {
		numbers.push({ path: file, added: 0, removed: 0 });
	}
	const log = await git(root, ['log', '--no-decorate', '-n', String(COMMITS), '--format=%h%x00%s', `${base}..HEAD`, '--']);
	const commits = log.split('\n').filter(Boolean).map(line => {
		const [sha, subject = ''] = line.split('\0');
		return { sha, subject };
	});
	const total = Number(await quiet(['rev-list', '--count', `${base}..HEAD`])) || commits.length;
	const uncommitted = (await git(root, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=all'])).split('\0').filter(Boolean).length;
	const tracked = file => git(root, ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', file]).then(() => true, () => false);
	return { root, base, ref, numbers, commits, total, uncommitted, tracked };
}

module.exports = { repository };
