'use strict';
// Where a log's `file:line` is now: the runner's path reduced to a file of the repository, never one outside the
// workspace folder, and the line carried from the run's commit to the working tree through the file's diff.
const fs = require('fs');
const path = require('path');

const SHA = /^[0-9a-f]{40}$/;
// `/home/runner/work/<repo>/<repo>/`, `D:\a\<repo>\<repo>\`, and `/__w/<repo>/<repo>/` in a container.
const RUNNER_ROOT = /^(?:[A-Za-z]:)?\/(?:.*?\/)?(?:work|a|__w)\/(?!\.\.?\/)([^/]+)\/\1\//;

/** The repository path a log names, `/`-separated; undefined for a path elsewhere on the runner. */
function repositoryPath(reported) {
	let file = reported.replace(/\\/g, '/').replace(/^file:\/\//, '');
	const rooted = RUNNER_ROOT.exec(file);
	if (rooted) {
		file = file.slice(rooted[0].length);
	} else if (file.startsWith('/') || /^[A-Za-z]:/.test(file)) {
		return undefined;
	}
	file = path.posix.normalize(file);
	return file === '.' || file === '..' || file.startsWith('../') || file.includes('\0') ? undefined : file;
}

/** `line` of the old side of a `git diff -U0` on the new side: `same`, `changed` or `deleted`. */
function mapLine(diff, line) {
	let shift = 0;
	for (const match of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
		const oldStart = Number(match[1]);
		const oldCount = match[2] === undefined ? 1 : Number(match[2]);
		const newStart = Number(match[3]);
		const newCount = match[4] === undefined ? 1 : Number(match[4]);
		// An insertion (`-a,0`) goes after line a.
		if (oldCount === 0 ? line <= oldStart : line < oldStart) {
			break;
		}
		if (line < oldStart + oldCount) {
			return newCount === 0 ? { line: Math.max(1, newStart), status: 'deleted' } : { line: newStart + Math.min(line - oldStart, newCount - 1), status: 'changed' };
		}
		shift += newCount - oldCount;
	}
	return { line: line + shift, status: 'same' };
}

const literal = file => file.replace(/[*?[\]\\]/g, '\\$&');
const bySuffix = (files, file) => {
	if (files.includes(file)) {
		return file;
	}
	const matches = files.filter(item => item.endsWith(`/${file}`));
	return matches.length === 1 ? matches[0] : undefined;
};

/** `git(args)` resolves git's stdout; `folder` is the workspace folder, the only place a file may be. */
function createLocator({ git, folder }) {
	let top;
	const trees = new Map();
	const repositoryRoot = async () => (top ??= (await git(['rev-parse', '--show-toplevel'])).trim());
	const hasCommit = sha => git(['cat-file', '-e', `${sha}^{commit}`]).then(() => true, () => false);
	const list = async args => (await git(args).catch(() => '')).split('\0').filter(Boolean);

	/** The file in the working tree, else in the run's commit. */
	async function find(file, sha) {
		const now = bySuffix(await list(['ls-files', '-z', '--full-name', '--cached', '--others', '--exclude-standard', '--', `:(top,literal)${file}`, `:(top,glob)**/${literal(file)}`]), file);
		if (now) {
			return { file: now, then: now };
		}
		if (!sha) {
			return undefined;
		}
		if (!trees.has(sha)) {
			trees.clear();
			trees.set(sha, await list(['ls-tree', '-r', '-z', '--name-only', '--full-tree', sha]));
		}
		const then = bySuffix(trees.get(sha), file);
		if (!then) {
			return undefined;
		}
		const renames = await list(['diff', '--ignore-submodules=dirty', '--name-status', '-z', '-M', '--diff-filter=R', sha]);
		for (let i = 0; i + 2 < renames.length; i += 3) {
			if (renames[i + 1] === then) {
				return { file: renames[i + 2], then };
			}
		}
		return { file: undefined, then };
	}

	function insideFolder(absolute) {
		try {
			const relative = path.relative(fs.realpathSync(folder), fs.realpathSync(absolute));
			return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
		} catch {
			return false;
		}
	}

	/**
	 * `{ status, repoPath, path, line, column, note }`: `ok` opens the same line, `changed` the nearest one, `gone` has
	 * nothing to open, `unknown` names no file of the repository. `repoPath` is the file at the run's commit.
	 */
	async function locate(cause, sha) {
		const file = cause.file && repositoryPath(cause.file);
		if (!file) {
			return { status: 'unknown' };
		}
		const commit = SHA.test(sha ?? '') && (await hasCommit(sha)) ? sha : undefined;
		const root = await repositoryRoot();
		const found = await find(file, commit);
		if (!found) {
			return { status: 'unknown' };
		}
		const absolute = found.file && path.join(root, found.file);
		if (!absolute || !fs.existsSync(absolute)) {
			return { status: 'gone', repoPath: found.then, note: `${found.then} is gone from the working tree.` };
		}
		if (!insideFolder(absolute)) {
			return { status: 'unknown', repoPath: found.then };
		}
		const result = { status: 'ok', repoPath: found.then, path: absolute, line: cause.line, column: cause.column };
		if (!commit) {
			return { ...result, note: `Commit ${String(sha).slice(0, 7)} is not in this clone, so the line may differ.` };
		}
		const paths = found.file === found.then ? [found.file] : [found.then, found.file];
		const diff = await git(['diff', '--unified=0', '--ignore-submodules=dirty', '-M', commit, '--', ...paths.map(item => `:(top,literal)${item}`)]);
		const mapped = mapLine(diff, cause.line);
		if (mapped.status === 'same') {
			return { ...result, line: mapped.line };
		}
		const note = `Line ${cause.line} of ${commit.slice(0, 7)} ${mapped.status === 'deleted' ? 'is gone' : 'has changed'} since the run.`;
		return { ...result, status: mapped.status === 'deleted' ? 'gone' : 'changed', line: mapped.line, column: undefined, note };
	}

	return { locate };
}

module.exports = { createLocator, mapLine, repositoryPath };
