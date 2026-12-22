'use strict';
// Replaces a configuration file in one step, and only if it is still the text the change was made from.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

/** The file behind `file`, through links, when it or some of its folders do not exist yet. */
async function resolve(file) {
	try {
		return await fs.promises.realpath(file);
	} catch (error) {
		if (error.code !== 'ENOENT') {
			throw error;
		}
		const link = await fs.promises.readlink(file).catch(() => undefined);
		if (link !== undefined) {
			return resolve(path.resolve(path.dirname(file), link));
		}
		return path.join(await resolve(path.dirname(file)), path.basename(file));
	}
}

/**
 * `expected` is the text read before the change, undefined for a new file. `root` set keeps a project's file inside
 * the project: a repository may ship a link that points at a file of the person's.
 */
async function writeFile(file, content, { expected, root } = {}) {
	const target = await resolve(file);
	if (root && !inside(target, await resolve(root))) {
		throw new Error('the file is a link that leads out of the project');
	}
	const current = async () =>
		fs.promises.readFile(target, 'utf8').catch(error => {
			if (error.code === 'ENOENT') {
				return undefined;
			}
			throw error;
		});
	const mode = await fs.promises.stat(target).then(stat => stat.mode & 0o777, () => (root ? 0o644 : 0o600));
	await fs.promises.mkdir(path.dirname(target), { recursive: true });
	const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
	try {
		await fs.promises.writeFile(temporary, content, { mode, flag: 'wx' });
		// The umask trims the mode of a new file.
		await fs.promises.chmod(temporary, mode);
		if ((await current()) !== expected) {
			throw new Error('the file changed in the meantime; try again');
		}
		await fs.promises.rename(temporary, target);
	} finally {
		await fs.promises.rm(temporary, { force: true });
	}
}

module.exports = { writeFile, inside };
