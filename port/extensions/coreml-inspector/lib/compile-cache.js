'use strict';
// Compiled copies of .mlmodel files and .mlpackage folders, made with `xcrun coremlcompiler compile` in a folder of
// the extension's global storage and named by the model's content hash, so that an unchanged model compiles once.
// The least recently used copies go when there are more than `maxEntries` or they take more than `maxBytes`.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { errorLine } = require('./exec');

const STALE_MS = 60 * 60 * 1000;
const exists = file => fs.promises.access(file).then(() => true, () => false);

class CompileCache {
	/**
	 * `run(file, args, options)` is lib/exec.js capture; `hash(path, signal)` resolves the content hash of a file or
	 * folder (the helper's `hash`).
	 */
	constructor({ dir, run, hash, maxEntries = 6, maxBytes = 2 * 1024 * 1024 * 1024 }) {
		this.dir = dir;
		this.run = run;
		this.hash = hash;
		this.maxEntries = maxEntries;
		this.maxBytes = maxBytes;
		this.inFlight = new Map();
	}

	/** The compiled folder of a model: the model itself when it is already compiled. */
	async compiled(model, { signal, onCompile } = {}) {
		if (model.kind === 'mlmodelc') {
			return model.root;
		}
		const key = (await this.hash(model.root, signal)).slice(0, 32);
		const entry = path.join(this.dir, key);
		const name = `${path.basename(model.root).replace(/\.(mlmodel|mlpackage)$/i, '')}.mlmodelc`;
		const out = path.join(entry, name);
		if (await exists(path.join(out, 'coremldata.bin'))) {
			const now = new Date();
			await fs.promises.utimes(entry, now, now).catch(() => {});
			return out;
		}
		if (!this.inFlight.has(key)) {
			this.inFlight.set(key, this.compile(model.root, entry, out, { signal, onCompile }).finally(() => this.inFlight.delete(key)));
		}
		return this.inFlight.get(key);
	}

	async compile(source, entry, out, { signal, onCompile }) {
		onCompile?.();
		await fs.promises.mkdir(this.dir, { recursive: true });
		const scratch = `${entry}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
		await fs.promises.mkdir(scratch, { recursive: true });
		try {
			const result = await this.run('xcrun', ['coremlcompiler', 'compile', source, scratch], { signal, timeoutMs: 15 * 60 * 1000 });
			if (result.aborted) {
				throw Object.assign(new Error('Cancelled.'), { code: 'cancelled' });
			}
			const compiled = path.join(scratch, path.basename(out));
			if (result.code !== 0 || !(await exists(path.join(compiled, 'coremldata.bin')))) {
				throw Object.assign(new Error(`coremlcompiler could not compile the model: ${errorLine(result)}`), { code: 'compile-failed' });
			}
			await fs.promises.rename(scratch, entry).catch(async error => {
				if (!(await exists(path.join(out, 'coremldata.bin')))) {
					throw error;
				}
			});
		} finally {
			await fs.promises.rm(scratch, { recursive: true, force: true });
		}
		await this.prune(path.basename(entry));
		return out;
	}

	/** Removes stale scratch folders and the oldest copies beyond the limits; `keep` is never removed. */
	async prune(keep) {
		let names;
		try {
			names = await fs.promises.readdir(this.dir);
		} catch {
			return;
		}
		const entries = [];
		for (const name of names) {
			const full = path.join(this.dir, name);
			const stat = await fs.promises.stat(full).catch(() => undefined);
			if (!stat) continue;
			if (name.includes('.tmp-')) {
				if (Date.now() - stat.mtimeMs > STALE_MS) {
					await fs.promises.rm(full, { recursive: true, force: true }).catch(() => {});
				}
				continue;
			}
			entries.push({ name, full, used: stat.mtimeMs, size: await folderSize(full) });
		}
		entries.sort((a, b) => (a.name === keep ? -1 : b.name === keep ? 1 : b.used - a.used));
		let total = 0;
		for (const [index, entry] of entries.entries()) {
			total += entry.size;
			if (index > 0 && (index >= this.maxEntries || total > this.maxBytes)) {
				await fs.promises.rm(entry.full, { recursive: true, force: true }).catch(() => {});
			}
		}
	}

	async clear() {
		await fs.promises.rm(this.dir, { recursive: true, force: true });
	}
}

async function folderSize(dir) {
	let total = 0;
	let entries;
	try {
		entries = await fs.promises.readdir(dir, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			total += await folderSize(full);
		} else if (entry.isFile()) {
			total += (await fs.promises.stat(full).catch(() => ({ size: 0 }))).size;
		}
	}
	return total;
}

module.exports = { CompileCache, folderSize };
