'use strict';
// The added lines that hold secrets: in the working tree, in the index, and in commits no remote has.
const fs = require('fs');
const path = require('path');
const { git, run } = require('../../agent-workspace/lib/git');
const { scan } = require('./detect');

const MAX_FILE = 1024 * 1024;
const MAX_PATCH = 64 * 1024 * 1024;
const MAX_UNTRACKED = 500;
const MAX_COMMITS = 500;
const PATCH = ['--no-ext-diff', '--no-textconv', '--no-color', '-U0', '--src-prefix=a/', '--dst-prefix=b/'];

const ESCAPES = { n: 10, t: 9, r: 13, '"': 34, '\\': 92 };

/** A path of a patch header, which git quotes when it holds quotes or control characters. */
function headerPath(raw) {
	let file = raw.replace(/\t$/, '');
	if (file.startsWith('"')) {
		file = Buffer.concat((file.slice(1, -1).match(/\\[0-7]{3}|\\.|[^\\]+/g) ?? []).map(part => {
			if (part[0] !== '\\') {
				return Buffer.from(part);
			}
			return Buffer.from([part.length === 4 ? parseInt(part.slice(1), 8) : ESCAPES[part[1]] ?? part.charCodeAt(1)]);
		})).toString();
	}
	return file.startsWith('b/') ? file.slice(2) : undefined;
}

/** `{ commit, file, lines }` of each file of a patch; a `\0hash subject` line starts a commit. */
function parsePatch(patch) {
	const files = [];
	let commit;
	let current;
	let header = false;
	let next = 0;
	for (const text of patch.split('\n')) {
		if (text.startsWith('\0')) {
			commit = { hash: text.slice(1, text.indexOf(' ')), subject: text.slice(text.indexOf(' ') + 1) };
			current = undefined;
		} else if (text.startsWith('diff --')) {
			header = true;
			current = undefined;
		} else if (header && text.startsWith('+++ ')) {
			const file = headerPath(text.slice(4));
			if (file !== undefined) {
				current = { commit, file, lines: [] };
				files.push(current);
			}
		} else if (text.startsWith('@@')) {
			header = false;
			next = Number(/\+(\d+)/.exec(text)?.[1] ?? 1) - 1;
		} else if (!header && current && text.startsWith('+')) {
			current.lines.push({ line: next++, text: text.slice(1).replace(/\r$/, '') });
		}
	}
	return files;
}

const found = files => files.filter(({ lines }) => !lines.some(({ text }) => text.includes('\0'))).flatMap(({ commit, file, lines }) => scan(lines, file).map(finding => ({ ...finding, file, commit })));

/** Marks a list that is not the whole answer. */
const partly = list => Object.assign(list, { incomplete: true });

/**
 * The secrets of a patch that `command` prints. The repository's attributes can call any file binary, which would hide
 * it from the patch: `--text` shows every file, and those that hold a NUL are left out here.
 */
async function secretsOf(root, [command, ...args], options) {
	const patch = text => git(root, [command, ...text, ...args], { ...options, maxBuffer: MAX_PATCH });
	try {
		return found(parsePatch(await patch(['--text'])));
	} catch (error) {
		if (error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
			throw error;
		}
		// Large binary files: what the rest holds still counts, but the caller must say that not all was read.
		return partly(found(parsePatch(await patch([]))));
	}
}

/** The root is spelled from `folder`, so that its files match the editor's even through a link. */
async function repositoryOf(folder) {
	const { code, stdout, stderr } = await run(folder, ['rev-parse', '--show-cdup', '--absolute-git-dir']);
	if (code !== 0 && !stderr.includes('not a git repository')) {
		throw new Error(stderr.trim() || `git rev-parse exited ${code}`);
	}
	const lines = stdout.split('\n');
	return code === 0 && lines.length > 2 ? { root: path.resolve(folder, lines[0]), gitDir: lines[1] } : undefined;
}

/** HEAD, or the empty tree of a repository without commits. */
async function base(root) {
	const { code } = await run(root, ['rev-parse', '-q', '--verify', 'HEAD']);
	return code === 0 ? 'HEAD' : (await git(root, ['hash-object', '-t', 'tree', '--stdin'], { input: '' })).trim();
}

async function staged(root, signal) {
	return secretsOf(root, ['diff', '--cached', ...PATCH, await base(root), '--'], { signal });
}

/** The text of a regular file of the repository, not through a link, unless it is large or binary. */
async function readText(file, limit = MAX_FILE) {
	const stat = await fs.promises.lstat(file);
	if (!stat.isFile() || stat.size > limit) {
		return undefined;
	}
	const text = await fs.promises.readFile(file, 'utf8');
	return text.includes('\0') ? undefined : text;
}

/** Secrets of the lines the working tree adds to HEAD, untracked files included. `cache` spares reading unchanged files. */
async function working(root, { signal, cache = new Map() } = {}) {
	const tracked = await secretsOf(root, ['diff', ...PATCH, await base(root), '--'], { signal });
	const untracked = (await git(root, ['ls-files', '--others', '--exclude-standard', '-z'], { signal })).split('\0').filter(Boolean);
	for (const file of untracked.slice(0, MAX_UNTRACKED)) {
		signal?.throwIfAborted();
		try {
			const full = path.join(root, file);
			const { mtimeMs, size } = await fs.promises.lstat(full);
			const key = `${mtimeMs} ${size}`;
			let entry = cache.get(full);
			if (entry?.key !== key) {
				const text = await readText(full);
				const lines = text?.split('\n').map((line, i) => ({ line: i, text: line.replace(/\r$/, '') })) ?? [];
				entry = { key, found: found([{ file, lines }]) };
				cache.set(full, entry);
			}
			tracked.push(...entry.found);
		} catch {
			// Gone since it was listed.
		}
	}
	return tracked;
}

/** Secrets added by the commits of HEAD that no remote-tracking branch has. */
async function unpushed(root, signal) {
	const range = ['HEAD', '--not', '--remotes'];
	if ((await run(root, ['rev-parse', '-q', '--verify', 'HEAD'])).code !== 0) {
		return { commits: 0, found: [] };
	}
	const commits = Number(await git(root, ['rev-list', '--count', ...range], { signal }));
	const list = await secretsOf(root, ['log', `-${MAX_COMMITS}`, '--no-show-signature', '--diff-merges=remerge', '--format=%x00%h %s', '-p', ...PATCH, ...range, '--'], { signal, timeout: 120_000 });
	return { commits, limit: MAX_COMMITS, found: list };
}

const OBJECT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function objects(ids) {
	if (!Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === 'string' && OBJECT.test(id))) {
		throw new Error('The request names no Git objects.');
	}
	return ids;
}

/** Secrets of the lines that `tree` has and none of `bases`, the parents of a commit to be made, has. */
async function proposed(root, tree, bases, signal) {
	objects([tree]);
	const lists = [];
	for (const parent of objects(bases)) {
		lists.push(await secretsOf(root, ['diff', ...PATCH, parent, tree, '--'], { signal }));
	}
	const place = one => `${one.file}\0${one.line}\0${one.start}`;
	const others = lists.slice(1).map(list => new Set(list.map(place)));
	// A partly read parent proves nothing about a line it does not list.
	const kept = lists[0].filter(one => others.every((other, i) => lists[i + 1].incomplete || other.has(place(one))));
	return lists.some(list => list.incomplete) ? partly(kept) : kept;
}

/** Secrets that exactly these commits add. */
async function inCommits(root, commits, signal) {
	const input = `${objects(commits).join('\n')}\n`;
	return secretsOf(root, ['log', '--no-walk=unsorted', '--stdin', '--root', '--no-show-signature', '--diff-merges=remerge', '--format=%x00%H %s', '-p', ...PATCH], { input, signal, timeout: 120_000 });
}

/**
 * Whether the tip of a remote-tracking branch holds the value; undefined when that could not be told.
 * The value goes through stdin: arguments are visible to other processes.
 */
async function onRemote(root, value, signal) {
	try {
		const refs = (await git(root, ['for-each-ref', '--count=50', '--sort=-committerdate', '--format=%(refname)', 'refs/remotes'], { signal })).split('\n').filter(Boolean);
		if (!refs.length) {
			return false;
		}
		// A key's header is in every key; a line of its body is its own.
		const parts = value.startsWith('-----BEGIN') ? value.split(/\n|\\[rn]/).filter(part => !part.includes('-----')) : [value];
		const longest = parts.reduce((a, b) => (b.length > a.length ? b : a), '').trim();
		if (!longest) {
			return undefined;
		}
		const { code } = await run(root, ['grep', '-q', '-F', '-f', '-', ...refs, '--'], { input: `${longest}\n`, signal });
		return code === 0 ? true : code === 1 ? false : undefined;
	} catch {
		signal?.throwIfAborted();
		return undefined;
	}
}

module.exports = { parsePatch, repositoryOf, staged, working, proposed, inCommits, unpushed, onRemote, readText };
