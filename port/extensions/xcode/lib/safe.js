'use strict';
// Every path that comes out of a project file is data from an untrusted workspace. These are the only places that turn
// such a value into a path, an argument or a boundary decision.
const fs = require('node:fs/promises');
const path = require('node:path');

const posix = path.posix;
const bad = text => typeof text !== 'string' || text === '' || text.includes('\0');

/** A path taken from a project file, resolved against its folder: absolute and normalized, so it never starts with "-". */
function projectPath(raw, base) {
	return bad(raw) || bad(base) || !base.startsWith('/') ? undefined : posix.resolve(base, raw);
}

/** A path handed to a command (an Explorer Uri, a tree element): absolute already, or refused. */
function absolutePath(raw) {
	return bad(raw) || !raw.startsWith('/') ? undefined : posix.normalize(raw);
}

/**
 * Arguments for the sweetpad CLI. Options are written `--flag=value`, so a value that begins with a dash is a value;
 * names and paths follow a `--`, so they are never read as options. An array value repeats the flag.
 */
function cliArgs(command, options, positionals) {
	const args = [...command];
	for (const [flag, value] of Object.entries(options ?? {})) {
		for (const one of Array.isArray(value) ? value : [value]) {
			args.push(one === true ? flag : `${flag}=${one}`);
		}
	}
	return positionals?.length > 0 ? [...args, '--', ...positionals] : args;
}

const MAX_LINKS = 32;

/** The real path of `file`, whose end may not exist yet. A dangling symlink counts as what it names: a write through it lands there. */
async function real(file, links = 0) {
	const parts = [];
	for (let current = file; ; current = posix.dirname(current)) {
		try {
			return posix.join(await fs.realpath(current), ...parts.reverse());
		} catch (error) {
			if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
				throw error;
			}
		}
		const target = await fs.readlink(current).catch(() => undefined);
		if (target !== undefined) {
			if (links === MAX_LINKS) {
				throw new Error(`Too many symbolic links: ${file}`);
			}
			return real(posix.join(posix.resolve(posix.dirname(current), target), ...parts.reverse()), links + 1);
		}
		if (current === '/') {
			return file;
		}
		parts.push(posix.basename(current));
	}
}

/** Is `file` under a workspace folder once symlinks are resolved? A file that does not exist yet counts by its nearest existing parent. */
async function insideWorkspace(file, folders) {
	const checked = absolutePath(file);
	if (!checked) {
		return false;
	}
	const target = await real(checked).catch(() => undefined);
	if (target === undefined) {
		return false;
	}
	for (const folder of folders) {
		const root = await real(posix.normalize(folder));
		if (target === root || target.startsWith(root.endsWith('/') ? root : `${root}/`)) {
			return true;
		}
	}
	return false;
}

module.exports = { projectPath, absolutePath, cliArgs, insideWorkspace };
