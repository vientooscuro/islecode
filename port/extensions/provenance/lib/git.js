'use strict';
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const { worktreeHomes } = require('./sessions');

// The repository's own configuration can name programs to run.
const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit', '-c', 'core.quotePath=false'];
const ENV = { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

function git(cwd, args, input, env) {
	return new Promise((resolve, reject) => {
		const child = childProcess.execFile('git', [...SAFE, ...args], { cwd, env: { ...process.env, ...ENV, ...env }, maxBuffer: 8 * 1024 * 1024, timeout: 15_000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
		child.stdin?.on('error', () => {});
		child.stdin?.end(input ?? '');
	});
}

const real = dir => {
	try {
		return fs.realpathSync(dir);
	} catch {
		return dir;
	}
};

// The repository of a file: its worktrees, the main one first, and what recognises a removed one.
async function repository(dir) {
	const top = real((await git(dir, ['rev-parse', '--show-toplevel'])).trim());
	const listed = (await git(dir, ['worktree', 'list', '--porcelain'])).split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
	const roots = [...new Set([...listed, ...listed.map(real), top])];
	const remotes = (await git(dir, ['config', '--get-regexp', '^remote\\..*\\.url$']).catch(() => '')).split('\n').map(line => line.split(' ')[1]).filter(Boolean);
	return { top, roots, homes: worktreeHomes(roots), remotes };
}

const UNCOMMITTED = /^0{40}/;

// `git blame --porcelain` as one entry per line, in order.
function parseBlame(output) {
	const commits = new Map();
	const entries = [];
	let commit;
	let line;
	for (const row of output.split('\n')) {
		const head = /^([0-9a-f]{40}) \d+ (\d+)/.exec(row);
		if (head) {
			if (!commits.has(head[1])) {
				commits.set(head[1], { sha: UNCOMMITTED.test(head[1]) ? undefined : head[1] });
			}
			commit = commits.get(head[1]);
			line = Number(head[2]) - 1;
		} else if (row.startsWith('\t')) {
			entries.push({ line, ...commit });
		} else if (commit) {
			const space = row.indexOf(' ');
			const key = row.slice(0, space);
			const value = row.slice(space + 1);
			if (key === 'author') {
				commit.author = value;
			} else if (key === 'author-time') {
				commit.authorTime = Number(value) * 1000;
			} else if (key === 'committer-time') {
				commit.committerTime = Number(value) * 1000;
			} else if (key === 'summary') {
				commit.summary = value;
			} else if (key === 'filename') {
				commit.filename = value;
			}
		}
	}
	return entries;
}

// `blame --contents` puts the text through the clean filter its attributes name, a command from the repository's
// configuration: every configured filter is emptied for that call.
async function withoutFilters(top) {
	const keys = (await git(top, ['config', '--name-only', '--get-regexp', '^filter\\.']).catch(() => '')).split('\n').filter(Boolean);
	const names = new Set(keys.map(key => key.slice(7, key.lastIndexOf('.'))));
	const pairs = [...names].flatMap(name => [['clean', ''], ['smudge', ''], ['process', ''], ['required', 'false']].map(([part, value]) => [`filter.${name}.${part}`, value]));
	return Object.fromEntries([['GIT_CONFIG_COUNT', String(pairs.length)], ...pairs.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])]);
}

// Blame of the lines as they are in the editor, saved or not. A file git does not know is all uncommitted.
async function blame(top, relative, contents, first, last) {
	const range = first === undefined ? [] : ['-L', `${first + 1},${last + 1}`];
	try {
		return parseBlame(await git(top, ['blame', '--porcelain', '--no-textconv', '-M', '-C', ...range, '--contents', '-', '--', relative], contents, await withoutFilters(top)));
	} catch {
		return [];
	}
}

const relative = (root, file) => path.relative(root, file).split(path.sep).join('/');

module.exports = { blame, git, parseBlame, relative, repository };
