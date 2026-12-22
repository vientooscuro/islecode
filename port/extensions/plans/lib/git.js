'use strict';
// Read-only git plumbing. None of these commands runs a filter, a diff driver or a hook.
const childProcess = require('node:child_process');

const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit', '-c', 'core.quotePath=false'];
const ENV = { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };
const LOG = ['log', '--no-show-signature', '--no-renames', '--no-ext-diff', '--no-textconv', '--relative'];
const MARK = '\x01';

/** The output, or nothing when git is missing, fails or takes too long. */
function git(cwd, args, { signal, input } = {}) {
	const env = { ...process.env, ...ENV };
	for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
		delete env[name];
	}
	return new Promise(resolve => {
		const child = childProcess.execFile('git', [...SAFE, '--literal-pathspecs', ...args], { cwd, env, signal, timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout) => resolve(error ? undefined : stdout));
		child.stdin?.on('error', () => {});
		child.stdin?.end(input ?? '');
	});
}

/** Tracked and untracked Markdown that is not ignored, relative to `cwd`; nothing outside a repository. */
async function markdownFiles(cwd, options) {
	// The pathspec magic below needs the pathspecs not to be literal.
	const out = await git(cwd, ['--no-literal-pathspecs', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate', '--', ':(icase)*.md', ':(icase)*.markdown'], options);
	return out?.split('\0').filter(Boolean);
}

/** `[{sha, time, subject, files: [[status, path]]}]`, newest first. */
function parseLog(out) {
	const commits = [];
	for (const line of out.split('\n')) {
		if (line.startsWith(MARK)) {
			const [sha, time, ...subject] = line.slice(1).split(' ');
			commits.push({ sha, time: Number(time) * 1000, subject: subject.join(' ').slice(0, 120), files: [] });
		} else if (line) {
			const tab = line.indexOf('\t');
			commits.at(-1)?.files.push([line.slice(0, tab), line.slice(tab + 1)]);
		}
	}
	return commits;
}

/** Each committed path's last commit time and the commit that added it. */
async function history(cwd, paths, options) {
	const found = new Map();
	for (let i = 0; i < paths.length; i += 500) {
		const out = await git(cwd, [...LOG, '-n', '2000', `--format=${MARK}%H %ct %s`, '--name-status', '--', ...paths.slice(i, i + 500)], options);
		for (const commit of parseLog(out ?? '')) {
			for (const [status, file] of commit.files) {
				const entry = found.get(file) ?? { time: commit.time };
				if (status === 'A') {
					entry.added ??= commit.sha;
				}
				found.set(file, entry);
			}
		}
	}
	return found;
}

/** The blob ids the index holds for the paths. */
async function indexed(cwd, paths, options) {
	const ids = new Map();
	for (let i = 0; i < paths.length; i += 500) {
		const out = await git(cwd, ['ls-files', '-s', '-z', '--', ...paths.slice(i, i + 500)], options);
		for (const entry of out?.split('\0') ?? []) {
			const tab = entry.indexOf('\t');
			if (tab > 0) {
				ids.set(entry.slice(tab + 1), entry.slice(0, tab).split(' ')[1]);
			}
		}
	}
	return ids;
}

/** For each of the files, the commits after `since` that created or changed it. */
async function changedSince(cwd, since, files, options) {
	const out = await git(cwd, [...LOG, '-n', '500', '--diff-filter=AM', `--format=${MARK}%h %ct %s`, '--name-status', `${since}..HEAD`, '--', ...files], options);
	const found = new Map();
	for (const commit of parseLog(out ?? '')) {
		for (const [, file] of commit.files) {
			const list = found.get(file) ?? [];
			list.push({ sha: commit.sha, subject: commit.subject });
			found.set(file, list);
		}
	}
	return found;
}

/** The ids among `shas` that name a commit, with their subjects. */
async function commitsOf(cwd, shas, options) {
	const found = new Map();
	if (!shas.length) {
		return found;
	}
	const out = await git(cwd, ['cat-file', '--batch-check'], { ...options, input: shas.map(sha => `${sha}^{commit}\n`).join('') });
	const known = (out?.split('\n') ?? []).map(line => line.split(' '));
	const real = shas.filter((sha, i) => known[i]?.[1] === 'commit');
	for (const sha of real.slice(0, 100)) {
		const subject = await git(cwd, ['log', '--no-show-signature', '-n', '1', '--format=%s', sha, '--'], options);
		found.set(sha, subject?.trim().slice(0, 120) ?? '');
	}
	return found;
}

/** The repository's other worktrees: `{path, branch}`. */
async function otherWorktrees(cwd, options) {
	const top = (await git(cwd, ['rev-parse', '--show-toplevel'], options))?.trim();
	const prefix = (await git(cwd, ['rev-parse', '--show-prefix'], options))?.trim() ?? '';
	const out = top && (await git(cwd, ['worktree', 'list', '--porcelain', '-z'], options));
	const list = [];
	for (const record of out?.split('\0\0') ?? []) {
		const fields = record.split('\0');
		const dir = fields.find(field => field.startsWith('worktree '))?.slice(9);
		if (dir && !fields.includes('bare') && !fields.some(field => field.startsWith('prunable'))) {
			list.push({ path: dir, branch: fields.find(field => field.startsWith('branch '))?.slice(7).replace('refs/heads/', '') });
		}
	}
	return { top, prefix, list };
}

module.exports = { git, markdownFiles, history, indexed, changedSince, commitsOf, otherWorktrees, parseLog };
