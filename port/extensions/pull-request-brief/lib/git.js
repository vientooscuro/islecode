'use strict';
// The few facts the brief reads itself: the fork point, the numbers and the commits.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit', '-c', 'core.quotepath=false'];
const ENV = { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };
const COMMITS = 100;

/** The first of the `git.path` setting and the absolute PATH entries; a name alone could run a program of the folder. */
function findGit(setting, searchPath = process.env.PATH ?? '', name = process.platform === 'win32' ? 'git.exe' : 'git') {
	const fromPath = searchPath.split(path.delimiter).filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, name));
	return [...[setting ?? []].flat().filter(file => typeof file === 'string'), ...fromPath].find(file => {
		try {
			return path.isAbsolute(file) && fs.statSync(file).isFile();
		} catch {
			return false;
		}
	});
}

function runner(program, signal) {
	return (cwd, args) => new Promise((resolve, reject) => {
		childProcess.execFile(program, [...SAFE, ...args], { cwd, env: { ...process.env, ...ENV }, signal, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
	});
}

/** `{root, base, ref, numbers, commits, total, uncommitted}`; `base` is the merge base with the default branch, else HEAD. */
async function repository(folder, { gitPath, baseBranch, signal } = {}) {
	const program = findGit(gitPath);
	if (!program) {
		throw new Error('Git was not found.');
	}
	const git = runner(program, signal);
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
	const numbers = (await git(root, ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base, '--'])).split('\0').filter(Boolean).map(line => {
		const [added, removed, ...file] = line.split('\t');
		return { path: file.join('\t'), added: Number(added) || 0, removed: Number(removed) || 0 };
	});
	for (const file of (await git(root, ['ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter(Boolean)) {
		numbers.push({ path: file, added: 0, removed: 0 });
	}
	const log = await git(root, ['log', '--no-show-signature', '--no-decorate', '-n', String(COMMITS), '--format=%h%x00%s', `${base}..HEAD`, '--']);
	const commits = log.split('\n').filter(Boolean).map(line => {
		const [sha, subject = ''] = line.split('\0');
		return { sha, subject };
	});
	const total = Number(await quiet(['rev-list', '--count', `${base}..HEAD`])) || commits.length;
	const uncommitted = (await git(root, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=all'])).split('\0').filter(Boolean).length;
	const tracked = file => git(root, ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', file]).then(() => true, () => false);
	return { root, base, ref, numbers, commits, total, uncommitted, tracked };
}

module.exports = { repository, findGit };
