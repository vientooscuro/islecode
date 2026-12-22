'use strict';

const fs = require('node:fs/promises');

const LIMIT = 1 << 20;

/** The disk, as the detection and the kinds see it: tests replace it whole. */
module.exports = {
	async list(dir) {
		try {
			return await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return [];
		}
	},
	/** The first `limit` bytes, or '' for what cannot be read. */
	async read(path, limit = LIMIT) {
		let handle;
		try {
			handle = await fs.open(path, 'r');
			const info = await handle.stat();
			const buffer = Buffer.alloc(Math.min(info.size, limit));
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
			return buffer.toString(limit === 4 ? 'latin1' : 'utf8', 0, bytesRead);
		} catch {
			return '';
		} finally {
			await handle?.close();
		}
	},
	async stat(path) {
		try {
			return await fs.stat(path);
		} catch {
			return undefined;
		}
	},
	async write(path, text) {
		await fs.mkdir(require('node:path').dirname(path), { recursive: true });
		await fs.writeFile(path, text);
	},
};
