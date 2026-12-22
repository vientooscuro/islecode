'use strict';
// Bounded reads of regular files that stay inside their folder.
const fs = require('node:fs');
const path = require('node:path');

const LIMIT = 1024 * 1024;

const inside = (root, file) => file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** The real path and stat of a file under `root` (itself real), or nothing when a link leads out. */
async function locate(root, relative) {
	try {
		const file = await fs.promises.realpath(path.resolve(root, relative));
		if (!inside(root, file)) {
			return undefined;
		}
		const stat = await fs.promises.stat(file);
		return { file, stat };
	} catch {
		return undefined;
	}
}

async function read(file) {
	let handle;
	try {
		// Non-blocking so a path swapped for a pipe cannot hang the open.
		handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > LIMIT) {
			return undefined;
		}
		const buffer = Buffer.alloc(stat.size);
		const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
		return buffer.subarray(0, bytesRead);
	} catch {
		return undefined;
	} finally {
		await handle?.close();
	}
}

module.exports = { locate, read, LIMIT };
