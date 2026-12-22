'use strict';
// Reads the current change from git: the files, their patch, a content hash of each and who imports them.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { git, gitLines } = require('./git');
const { PatchParser, LIMITS } = require('./patch');
const { classify } = require('./classify');
const { publicModules } = require('./entry');
const { coverageOf } = require('./coverage');
const safe = require('./safe');
const { baseName, isTest, isDoc, isLockfile } = require('./paths');

const MAX_FILES = 1500;
const MAX_UNTRACKED_BYTES = 512 * 1024;
const MAX_HASHED = 2000;

class NoRepository extends Error {}

async function repository(folder, signal) {
	try {
		const out = await git(folder, ['rev-parse', '--show-toplevel', '--absolute-git-dir'], { signal });
		const [root, gitDir] = out.split('\n');
		return { root, gitDir };
	} catch (error) {
		if (error.code === 'ENOENT') {
			throw new NoRepository('missing');
		}
		if (/not a git repository|must be run in a work tree/i.test(error.stderr ?? '')) {
			throw new NoRepository('none');
		}
		throw error;
	}
}

const quiet = promise => promise.then(out => out.trim(), () => '');

async function headCommit(root, signal) {
	return quiet(git(root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'], { signal }));
}

/** The commit the change is compared with: HEAD, or in branch mode the merge base with the default branch. */
async function baseOf(root, mode, branch, signal) {
	const head = await headCommit(root, signal);
	if (!head) {
		// A repository without a commit compares with the empty tree.
		return { base: (await git(root, ['hash-object', '-t', 'tree', '--stdin'], { signal, input: '' })).trim(), label: 'no commits' };
	}
	if (mode !== 'branch') {
		return { base: head, label: 'HEAD' };
	}
	const remoteHead = await quiet(git(root, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], { signal }));
	for (const name of [branch, remoteHead, 'origin/main', 'origin/master', 'main', 'master']) {
		if (!name || name.startsWith('-')) {
			continue;
		}
		const base = await quiet(git(root, ['merge-base', 'HEAD', name], { signal }));
		if (base) {
			return { base, label: name };
		}
	}
	return { base: head, label: 'HEAD', noBranch: true };
}

/** `git diff --raw -z`: one entry per file, renames with their old path. */
function parseRaw(out) {
	const fields = out.split('\0');
	const entries = new Map();
	for (let i = 0; i + 1 < fields.length;) {
		const meta = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])(\d*)$/.exec(fields[i]);
		if (!meta) {
			i++;
			continue;
		}
		const [, oldMode, newMode, oldSha, , letter, score] = meta;
		const renamed = letter === 'R' || letter === 'C';
		const file = fields[i + (renamed ? 2 : 1)];
		const previous = entries.get(file);
		// A conflicted path is listed as U and once more as M.
		entries.set(file, {
			path: file,
			oldPath: renamed ? fields[i + 1] : undefined,
			status: previous?.status === 'U' || letter === 'U' ? 'U' : letter === 'T' ? 'M' : letter === 'C' ? 'A' : letter,
			similarity: score ? Number(score) : undefined,
			oldMode,
			newMode,
			oldSha: previous?.oldSha && /^0+$/.test(oldSha) ? previous.oldSha : oldSha,
			submodule: oldMode === '160000' || newMode === '160000',
		});
		i += renamed ? 3 : 2;
	}
	return entries;
}

/** An untracked file as an added one, read up to the cap. A link is its target; it is never followed. */
function readUntracked(root, file, parser) {
	const full = path.join(root, file);
	const entry = { path: file, status: 'A', untracked: true, oldSha: '0'.repeat(40) };
	const stat = fs.lstatSync(full);
	if (stat.isDirectory()) {
		return { ...entry, submodule: true };
	}
	let content;
	let truncated = false;
	if (stat.isSymbolicLink()) {
		entry.newMode = '120000';
		content = Buffer.from(fs.readlinkSync(full));
	} else if (stat.isFile()) {
		entry.newMode = stat.mode & 0o111 ? '100755' : '100644';
		const buffer = Buffer.alloc(Math.min(stat.size, MAX_UNTRACKED_BYTES));
		const fd = fs.openSync(full, 'r');
		try {
			content = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0));
		} finally {
			fs.closeSync(fd);
		}
		truncated = stat.size > content.length;
	} else {
		return { ...entry, binary: true };
	}
	if (content.subarray(0, 8000).includes(0)) {
		return { ...entry, binary: true };
	}
	const lines = content.toString().split('\n');
	if (lines[lines.length - 1] === '') {
		lines.pop();
	}
	parser.begin(file);
	parser.push(`@@ -0,0 +1,${lines.length} @@`);
	for (const line of lines) {
		parser.push(`+${line}`);
	}
	return { ...entry, truncated };
}

const MAX_INNER_FILES = 2000;

/**
 * A digest of everything a nested repository holds beyond its own HEAD: the content of changed and untracked files,
 * nested ones included. Throws when git cannot tell, so that no reviewed state matches.
 */
async function fingerprint(directory, signal, depth = 0) {
	const run = args => git(directory, args, { signal });
	// An empty submodule folder belongs to the repository around it.
	if (depth > 4 || fs.realpathSync((await run(['rev-parse', '--show-toplevel'])).replace(/\n$/, '')) !== fs.realpathSync(directory)) {
		throw new Error('not a repository of its own');
	}
	const head = await run(['rev-parse', '--verify', 'HEAD']);
	const raw = await run(['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', 'HEAD', '--']);
	const untracked = (await run(['ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter(Boolean);
	const gitlinks = (await run(['ls-files', '-s', '-z'])).split('\0').filter(line => line.startsWith('160000 ')).map(line => line.slice(line.indexOf('\t') + 1));
	const changed = raw.split('\0').filter((field, i) => i % 2 === 1);
	const paths = [...new Set([...changed, ...untracked, ...gitlinks])].sort();
	if (paths.length > MAX_INNER_FILES) {
		throw new Error('too many files to tell');
	}
	const digest = crypto.createHash('sha1').update(head).update(raw);
	const plain = [];
	for (const file of paths) {
		const full = path.join(directory, file);
		const stat = fs.lstatSync(full, { throwIfNoEntry: false });
		digest.update(`\0${file}\0`);
		if (stat?.isSymbolicLink()) {
			digest.update(fs.readlinkSync(full));
		} else if (stat?.isFile()) {
			plain.push(file);
		} else if (stat?.isDirectory()) {
			digest.update(await fingerprint(full, signal, depth + 1));
		}
	}
	for (let i = 0; i < plain.length; i += 200) {
		digest.update(await run(['hash-object', '--', ...plain.slice(i, i + 200)]));
	}
	return digest.digest('hex');
}

/** The blob id of each file's current content; the reviewed state is bound to it. */
async function hashWorkingFiles(root, entries, signal) {
	const plain = [];
	for (const entry of entries) {
		entry.newSha = '';
		if (entry.status === 'D') {
			continue;
		}
		let stat;
		try {
			stat = fs.lstatSync(path.join(root, entry.path));
		} catch {
			continue;
		}
		if (stat.isSymbolicLink()) {
			entry.newSha = crypto.createHash('sha1').update(fs.readlinkSync(path.join(root, entry.path))).digest('hex');
		} else if (stat.isFile()) {
			entry.bytes = stat.size;
			entry.mtime = stat.mtimeMs;
			plain.push(entry);
		} else if (entry.submodule) {
			entry.newSha = await fingerprint(path.join(root, entry.path), signal).catch(error => {
				if (signal?.aborted) {
					throw error;
				}
				return `unknown:${crypto.randomUUID()}`;
			});
		}
	}
	for (let i = 0; i < plain.length; i += 200) {
		const chunk = plain.slice(i, i + 200);
		const hash = paths => git(root, ['hash-object', '--', ...paths], { signal }).then(out => out.trim().split('\n'));
		// One file removed meanwhile fails the whole call: then ask one by one.
		const shas = await hash(chunk.map(entry => entry.path)).catch(async error => {
			if (signal?.aborted) {
				throw error;
			}
			const one = [];
			for (const entry of chunk) {
				one.push(await hash([entry.path]).then(out => out[0], () => ''));
			}
			return one;
		});
		shas.forEach((sha, j) => {
			chunk[j].newSha = sha;
		});
	}
}

/** `mv` without staging is a deletion and an untracked file to git: the same content makes it one rename. */
function pairMoves(list, patches) {
	const deleted = new Map(list.filter(entry => entry.status === 'D' && !entry.submodule).map(entry => [entry.oldSha, entry]));
	const gone = new Set();
	for (const entry of list) {
		const from = entry.untracked && entry.bytes > 0 && deleted.get(entry.newSha);
		if (from) {
			deleted.delete(entry.newSha);
			gone.add(from);
			Object.assign(entry, { status: 'R', similarity: 100, oldPath: from.path, oldSha: from.oldSha, oldMode: from.oldMode });
			patches.delete(from.path);
			patches.delete(entry.path);
		}
	}
	return list.filter(entry => !gone.has(entry));
}

/** Files the base's attributes call generated; the change under review cannot add itself. */
async function generatedByAttributes(root, base, paths, signal) {
	const found = new Set();
	if (!paths.length) {
		return found;
	}
	// A git without --source (before 2.40) marks none.
	const out = await git(root, ['check-attr', `--source=${base}`, '-z', '--stdin', 'linguist-generated'], { signal, input: `${paths.join('\0')}\0` }).catch(error => {
		if (signal?.aborted) {
			throw error;
		}
		return '';
	});
	const fields = out.split('\0');
	for (let i = 0; i + 2 < fields.length; i += 3) {
		if (fields[i + 2] === 'set' || fields[i + 2] === 'true') {
			found.add(fields[i]);
		}
	}
	return found;
}

/** The new line numbers each file adds, with when it was last written; only files read in full. */
function addedLines(entries, patches) {
	const wanted = new Map();
	for (const { path: file, mtime, truncated } of entries) {
		const patch = patches.get(file);
		if (!patch || patch.truncated || truncated || mtime === undefined) {
			continue;
		}
		const lines = [];
		for (const hunk of patch.hunks) {
			let at = hunk.newStart;
			for (const line of hunk.lines) {
				if (line[0] === '+') {
					lines.push(at);
				}
				at += line[0] !== '-' ? 1 : 0;
			}
		}
		if (lines.length) {
			wanted.set(file, { lines, mtime });
		}
	}
	return wanted;
}

const MAX_PROVEN_BYTES = 1024 * 1024;
const MAX_PROVEN_TOTAL = 16 * 1024 * 1024;

/** The current content of the files whose change looks like layout, within a bound: the rest stay unproven. */
async function contentsToProve(root, entries, patches, signal) {
	const contents = new Map();
	let total = 0;
	for (const { path: file, status, bytes } of entries) {
		if ((status !== 'M' && status !== 'R') || bytes === undefined || bytes > MAX_PROVEN_BYTES || total + bytes > MAX_PROVEN_TOTAL || !safe.needsContent(file, patches.get(file))) {
			continue;
		}
		total += bytes;
		try {
			contents.set(file, await fs.promises.readFile(path.join(root, file), { encoding: 'utf8', signal }));
		} catch (error) {
			if (signal?.aborted) {
				throw error;
			}
		}
	}
	return contents;
}

const GENERIC = new Set(['index', 'mod', 'lib', 'main', '__init__', 'init']);

/** How many files of the repository import each changed one, found by one bounded search for the changed names. */
async function importers(root, entries, signal) {
	const names = new Map();
	for (const { path: file, status } of entries) {
		if (status === 'D' || isTest(file) || isDoc(file) || isLockfile(file) || names.size >= 100) {
			continue;
		}
		const parts = file.split('/');
		let name = baseName(file).replace(/\.[^.]+$/, '');
		if (GENERIC.has(name)) {
			name = parts[parts.length - 2] ?? '';
		}
		if (/^[\w-]{3,}$/.test(name) && /\.(m?[jt]sx?|c[jt]s|py|rs|go|java|kt|swift|c|h|cpp|hpp|rb|php|vue|svelte)$/.test(file)) {
			names.set(name, [...(names.get(name) ?? []), file]);
		}
	}
	const counts = new Map();
	if (!names.size) {
		return counts;
	}
	const seen = new Map();
	const pattern = `^[[:space:]]*(import|from|use|pub use|mod|#include|#import|require|export .* from|(const|let|var) .*require)[^;]*[/."':{<[:space:]](${[...names.keys()].join('|')})([^A-Za-z0-9_-]|$)`;
	const finder = new RegExp(`[/."':{<\\s](${[...names.keys()].join('|')})(?![\\w-])`, 'g');
	try {
		await gitLines(root, ['grep', '-I', '-E', '--untracked', '--no-color', '--full-name', '-e', pattern], line => {
			const colon = line.indexOf(':');
			const from = line.slice(0, colon);
			for (const match of line.slice(colon + 1).matchAll(finder)) {
				const set = seen.get(match[1]) ?? new Set();
				seen.set(match[1], set.add(from));
			}
		}, { signal, maxBytes: 2 * 1024 * 1024, timeout: 10_000 });
	} catch (error) {
		if (signal?.aborted) {
			throw error;
		}
		// git grep exits 1 without a match; centrality is a hint, so any failure means none.
	}
	for (const [name, files] of names) {
		for (const file of files) {
			const set = seen.get(name);
			if (set) {
				counts.set(file, set.size - (set.has(file) ? 1 : 0));
			}
		}
	}
	return counts;
}

/**
 * The change of the working tree of `folder`'s repository against HEAD or the merge base:
 * `{ root, gitDir, mode, base, label, files, omitted, cut }`.
 */
async function collect(folder, { mode = 'uncommitted', baseBranch = '', signal } = {}) {
	const { root, gitDir } = await repository(folder, signal);
	const { base, label, noBranch } = await baseOf(root, mode, baseBranch, signal);
	const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', '--submodule=short', '--ignore-submodules=none'];
	const raw = await git(root, [...diff, '--raw', '-z', '--abbrev=40', base, '--'], { signal });
	const entries = parseRaw(raw);
	// A comparison with a commit shows a conflicted file as modified: the index knows.
	for (const line of (await git(root, ['ls-files', '-u', '-z'], { signal })).split('\0')) {
		const entry = entries.get(line.slice(line.indexOf('\t') + 1));
		if (line && entry) {
			entry.status = 'U';
		}
	}
	const parser = new PatchParser();
	const { cut } = await gitLines(root, [...diff, '-U3', '--src-prefix=a/', '--dst-prefix=b/', base, '--'], line => parser.push(line), { signal });
	let list = [...entries.values()];
	let omitted = Math.max(0, list.length - MAX_FILES);
	list = list.slice(0, MAX_FILES);
	const untracked = (await git(root, ['ls-files', '-z', '--others', '--exclude-standard'], { signal })).split('\0').filter(Boolean);
	for (const file of untracked) {
		if (list.length >= MAX_FILES || entries.has(file.replace(/\/$/, ''))) {
			omitted++;
			continue;
		}
		signal?.throwIfAborted();
		try {
			list.push(readUntracked(root, file.replace(/\/$/, ''), parser));
		} catch {
			// Removed since it was listed: the next refresh shows the truth.
		}
		if (list.length % 50 === 0) {
			await new Promise(setImmediate);
		}
	}
	// A patch cut off leaves the last files without their lines.
	if (cut) {
		for (const entry of list) {
			entry.truncated ||= !parser.files.has(entry.path);
		}
	}
	await hashWorkingFiles(root, list.slice(0, MAX_HASHED), signal);
	list = pairMoves(list, parser.files);
	const counts = await importers(root, list, signal);
	const generated = await generatedByAttributes(root, base, list.map(entry => entry.path), signal);
	const coverage = await coverageOf(root, addedLines(list, parser.files), { signal });
	const contents = await contentsToProve(root, list, parser.files, signal);
	const files = classify(list, parser.files, counts, { generated, isPublic: publicModules(root), coverage, contents });
	for (const file of files) {
		file.hash = `${file.oldSha}:${file.newSha}:${file.oldPath ?? ''}:${file.status}:${file.newMode ?? ''}`;
	}
	return { root, gitDir, mode, base, label, noBranch: Boolean(noBranch), files, omitted, cut, lineLimit: LIMITS.fileLines };
}

module.exports = { collect, parseRaw, repository, NoRepository };
