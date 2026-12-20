'use strict';
// Which of the files a deleted target owned may be offered for the Trash. The paths come from the project file, so they
// are untrusted: only a real file or folder strictly inside the project's own folder, reached without a symlink, that holds
// no project, workspace, package or VCS folder and that nothing else in the project refers to.
const fs = require('node:fs/promises');
const path = require('node:path');

const posix = path.posix;
const FORBIDDEN = /(?:^|\/)(?:\.git|\.hg|\.svn|Package\.swift|[^/]*\.(?:xcodeproj|xcworkspace))(?:\/|$)/i;
const MAX_ENTRIES = 50000;

// Does the tree at `file` hold a name that must never go? Symlinks are not followed.
async function holdsForbidden(file) {
	let seen = 0;
	const stack = [file];
	while (stack.length > 0) {
		const current = stack.pop();
		if (FORBIDDEN.test(current) || ++seen > MAX_ENTRIES) {
			return true;
		}
		const info = await fs.lstat(current);
		if (info.isDirectory() && !info.isSymbolicLink()) {
			for (const name of await fs.readdir(current)) {
				stack.push(posix.join(current, name));
			}
		}
	}
	return false;
}

async function check({ dir, realDir, xcodeproj, file, kept }) {
	if (typeof file !== 'string' || !posix.isAbsolute(file) || file !== posix.normalize(file) || file.includes('\0')) {
		return 'not an absolute path';
	}
	if (dir !== posix.dirname(xcodeproj) || file === dir || !file.startsWith(`${dir}/`)) {
		return 'not strictly inside the project folder';
	}
	if (file === xcodeproj || xcodeproj.startsWith(`${file}/`)) {
		return 'holds the project';
	}
	// Each step below the project folder must be a real file or folder, never a link.
	let current = dir;
	for (const part of file.slice(dir.length + 1).split('/')) {
		current = posix.join(current, part);
		let info;
		try {
			info = await fs.lstat(current);
		} catch {
			return 'does not exist';
		}
		if (info.isSymbolicLink()) {
			return 'is, or is reached through, a symbolic link';
		}
	}
	if ((await fs.realpath(file)) !== posix.join(realDir, file.slice(dir.length + 1))) {
		return 'resolves to another place';
	}
	if (await holdsForbidden(file)) {
		return 'holds a project, workspace, package or version control folder';
	}
	const canonical = posix.join(realDir, file.slice(dir.length + 1));
	if (kept.some(other => other === canonical || other.startsWith(`${canonical}/`) || other === file || other.startsWith(`${file}/`))) {
		return 'is still referenced by the project';
	}
	return undefined;
}

/** `kept` are the resolved paths of everything that stays in the project. Returns { allowed, refused: [{ path, reason }] }. */
async function deletable({ dir, xcodeproj, candidates, kept = [] }) {
	const realDir = await fs.realpath(dir);
	const allowed = [];
	const refused = [];
	// Kept paths can themselves name the same files through aliases. Resolve only for the Trash operation.
	const referenced = new Set(kept.filter(Boolean));
	if (candidates.length > 0) {
		const paths = [...referenced];
		for (let i = 0; i < paths.length; i += 32) {
			await Promise.all(paths.slice(i, i + 32).map(async file => {
				const resolved = await fs.realpath(file).catch(() => undefined);
				if (resolved) referenced.add(resolved);
			}));
		}
	}
	const retained = [...referenced];
	for (const file of candidates) {
		const reason = await check({ dir, realDir, xcodeproj, file, kept: retained }).catch(() => 'could not be checked');
		(reason ? refused.push({ path: file, reason }) : allowed.push(file));
	}
	return { allowed, refused };
}

module.exports = { deletable };
