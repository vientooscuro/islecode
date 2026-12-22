'use strict';
// The declarations of the repository, read again only where a file changed, and the check of a change against them.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { entries, compare, better } = require('./match');
const { included, generated, languageOf } = require('./rules');
const { mergeBase, changedFiles, listFiles } = require('./git');

const MAX_FILE = 256 * 1024;
const MAX_FILES = 20_000;
const MAX_ENTRIES = 80_000;
const MAX_CHANGED = 300;
const SLICE_MS = 15;
const READS = 32;

/** Lets other extensions run; rejects when the check was cancelled. */
function pacer(signal) {
	let since = performance.now();
	return async () => {
		signal?.throwIfAborted();
		if (performance.now() - since > SLICE_MS) {
			await new Promise(setImmediate);
			since = performance.now();
			signal?.throwIfAborted();
		}
	};
}

/** The text of a regular file of bounded size; a link could lead out of the workspace. */
async function readSource(file, info) {
	info ??= await fs.lstat(file);
	return info.isFile() && info.size <= MAX_FILE ? fs.readFile(file, 'utf8') : undefined;
}

class Index {
	constructor(root) {
		this.root = root;
		this.files = new Map();
		this.count = 0;
	}

	/** Returns how many files were parsed. */
	async update(files, signal) {
		const pause = pacer(signal);
		const wanted = files.filter(included).slice(0, MAX_FILES);
		const keep = new Set(wanted);
		for (const file of this.files.keys()) {
			if (!keep.has(file)) {
				this.drop(file);
			}
		}
		let parsed = 0;
		for (let at = 0; at < wanted.length; at += READS) {
			const batch = await Promise.all(wanted.slice(at, at + READS).map(async file => {
				try {
					const info = await fs.lstat(path.join(this.root, file));
					const stamp = `${info.mtimeMs}:${info.size}`;
					if (this.files.get(file)?.stamp === stamp) {
						return undefined;
					}
					return { file, stamp, text: await readSource(path.join(this.root, file), info) };
				} catch {
					return { file, stamp: '', text: undefined };
				}
			}));
			for (const read of batch) {
				if (read) {
					parsed += this.add(read) ? 1 : 0;
					await pause();
				}
			}
		}
		return parsed;
	}

	add({ file, stamp, text }) {
		const hash = text === undefined ? '' : createHash('sha1').update(text).digest('base64');
		const old = this.files.get(file);
		if (old && old.hash === hash) {
			old.stamp = stamp;
			return false;
		}
		this.drop(file);
		const found = text === undefined || generated(text) || this.count >= MAX_ENTRIES ? [] : entries(text, file, languageOf(file));
		this.files.set(file, { stamp, hash, entries: found });
		this.count += found.length;
		return true;
	}

	drop(file) {
		this.count -= this.files.get(file)?.entries.length ?? 0;
		this.files.delete(file);
	}

	/** The best existing declaration for an added one; of two added ones only the later is reported. */
	best(entry, added) {
		let found;
		for (const file of this.files.values()) {
			for (const other of file.entries) {
				if (other === entry || (added.has(other) && (other.path > entry.path || (other.path === entry.path && other.line > entry.line)))) {
					continue;
				}
				const result = compare(entry, other);
				if (result && better(result, found)) {
					found = { ...result, entry, other };
				}
			}
		}
		return found;
	}
}

/** The declarations of the changed files that the base version of each did not have. */
function addedEntries(now, before) {
	const had = new Map();
	for (const entry of before) {
		const key = `${entry.kind} ${entry.name}`;
		had.set(key, (had.get(key) ?? 0) + 1);
	}
	return now.filter(entry => {
		const key = `${entry.kind} ${entry.name}`;
		const left = had.get(key) ?? 0;
		had.set(key, left - 1);
		return left <= 0;
	});
}

/** `{ findings, added, files, parsed }` for the working tree against the merge base. */
async function check(index, git, signal) {
	const base = await mergeBase(git);
	const changed = await changedFiles(git, base);
	const parsed = await index.update(await listFiles(git), signal);
	const pause = pacer(signal);
	const added = new Set();
	let looked = 0;
	for (const [file, from] of changed) {
		const now = index.files.get(file)?.entries;
		if (!now?.length || ++looked > MAX_CHANGED) {
			continue;
		}
		let before = [];
		if (from !== undefined) {
			// A file too large to read at the base counts as unchanged rather than all new.
			const old = await git(['cat-file', 'blob', `${base}:./${from}`], { maxBuffer: MAX_FILE }).catch(() => undefined);
			if (old === undefined) {
				continue;
			}
			before = entries(old, from, languageOf(from) ?? languageOf(file));
		}
		for (const entry of addedEntries(now, before)) {
			added.add(entry);
		}
		await pause();
	}
	const findings = [];
	for (const entry of added) {
		const found = index.best(entry, added);
		if (found) {
			findings.push(found);
		}
		await pause();
	}
	return { findings, added: added.size, files: index.files.size, parsed };
}

module.exports = { Index, check, addedEntries, readSource };
