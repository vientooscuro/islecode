'use strict';
// Bounded reads of regular files. From the workspace a link is never followed out of it.
const fs = require('fs');
const path = require('path');

const MAX_FILE = 24 * 1024 * 1024;

/**
 * `{ text }`, `{ problem }` for a file that is there and is not read, undefined for one that is not there.
 * `within` is the workspace a link may not leave.
 */
async function readBounded(file, { within, max = MAX_FILE } = {}) {
	let handle;
	try {
		await fs.promises.lstat(file);
		let real = file;
		if (within) {
			real = await fs.promises.realpath(file);
			const relative = path.relative(await fs.promises.realpath(within), real);
			if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
				return { problem: 'link' };
			}
		}
		// Without O_NONBLOCK opening a pipe waits for its writer.
		handle = await fs.promises.open(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
		const stat = await handle.stat();
		if (!stat.isFile()) {
			return { problem: 'unreadable' };
		}
		if (stat.size > max) {
			return { problem: 'large' };
		}
		return { text: await handle.readFile('utf8') };
	} catch (error) {
		return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? undefined : { problem: 'unreadable' };
	} finally {
		await handle?.close();
	}
}

module.exports = { readBounded, MAX_FILE };
