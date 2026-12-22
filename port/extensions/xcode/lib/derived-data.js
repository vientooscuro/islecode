'use strict';
// Which derived data folder belongs to a project, and whether it may be deleted. Whatever is not surely Xcode's own
// output of that project is refused with the reason.
const fs = require('node:fs/promises');
const path = require('node:path');
const { containsPath } = require('./safe');
const xmlplist = require('./xmlplist');

const STANDARD = 'Library/Developer/Xcode/DerivedData';
// A build database names the folder's running builds: in the products and in the index's own build.
const DATABASES = ['Build', 'Index.noindex/Build'].map(folder => `${folder}/Intermediates.noindex/XCBuildData/build.db`);
// A folder with one of these at its top is somebody's project, whatever else is in it.
const SOURCES = /^(?:\.git|\.hg|\.svn|Package\.swift|.*\.(?:xcodeproj|xcworkspace))$/i;

const lstat = file => fs.lstat(file).catch(error => {
	if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
	throw error;
});
const isFolder = async file => (await lstat(file))?.isDirectory() === true;
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

/** Xcode's folder for every project: `custom` is IDECustomDerivedDataLocation of com.apple.dt.Xcode, relative to the project when not absolute. */
function derivedDataRoot(home, custom, container) {
	if (!custom) return path.join(home, STANDARD);
	const expanded = custom === '~' || custom.startsWith('~/') ? home + custom.slice(1) : custom;
	return path.resolve(path.dirname(container), expanded);
}

/** The project info.plist says the folder was made for; undefined without the file, null when it cannot be read. */
async function workspacePath(folder, readBinary) {
	const file = path.join(folder, 'info.plist');
	const info = await lstat(file);
	if (!info) return undefined;
	if (!info.isFile()) return null;
	try {
		const text = await fs.readFile(file, 'utf8');
		const value = text.startsWith('bplist') ? await readBinary?.(file) : xmlplist.toJs(xmlplist.parse(text).root).WorkspacePath;
		return typeof value === 'string' && path.isAbsolute(value) ? value : null;
	} catch {
		return null;
	}
}

/** One path can be spelled in several ways: through /tmp, or in other capitals. */
async function samePath(a, b) {
	if (path.normalize(a) === path.normalize(b)) return true;
	const [first, second] = await Promise.all([a, b].map(file => fs.stat(file).catch(() => undefined)));
	return !!first && !!second && sameFile(first, second);
}

async function belongs(folder, containers, readBinary) {
	const owner = await workspacePath(folder, readBinary);
	if (!owner) return owner;
	for (const container of containers) {
		if (await samePath(owner, container)) return true;
	}
	return false;
}

/** Is `folder` one of `kept`, or a folder above one? */
async function holds(folder, kept) {
	const target = await fs.stat(folder);
	for (const file of kept) {
		let current = await fs.realpath(file).catch(() => path.resolve(file));
		for (;;) {
			const info = await fs.stat(current).catch(() => undefined);
			if (info && sameFile(info, target)) return true;
			const parent = path.dirname(current);
			if (parent === current) break;
			current = parent;
		}
	}
	return false;
}

/** A path inside the workspace whose folders lead out of it. */
async function throughLink(file, workspaceFolders) {
	for (const folder of workspaceFolders) {
		if (!containsPath(folder, file)) continue;
		const parent = path.dirname(file);
		if (containsPath(folder, parent) && await fs.realpath(parent) !== path.join(await fs.realpath(folder), path.relative(folder, parent))) return true;
	}
	return false;
}

/** Why a folder must stay, or undefined. `kept` are the workspace, the projects, home and the DerivedData roots. */
async function refusal(folder, { containers, kept, readBinary }) {
	const info = await lstat(folder);
	if (info.isSymbolicLink()) return 'it is a symbolic link';
	if (!info.isDirectory()) return 'it is not a folder';
	if (await holds(folder, kept)) return 'it is or holds the workspace, the project, the home folder or the DerivedData folder of every project';
	if ((await fs.readdir(folder)).some(name => SOURCES.test(name))) return 'it holds a project or a repository';
	const owner = await belongs(folder, containers, readBinary);
	if (owner === true) return undefined;
	if (owner === false) return 'its info.plist names another project';
	if (owner === null) return 'its info.plist cannot be read';
	const layout = await Promise.all(['Build', 'Index.noindex'].map(name => isFolder(path.join(folder, name))));
	return layout.every(Boolean) ? undefined : 'it does not look like a folder of Xcode: it has neither its info.plist nor Build and Index.noindex';
}

/**
 * The folders to delete for `containers`, and the ones that stay: { folders, refused: [{ path, reason }] }.
 * With `configured` the builds go there, so no other folder counts.
 */
async function locate({ containers, workspaceFolders = [], home, custom, configured, readBinary }) {
	const roots = [...new Set([derivedDataRoot(home, undefined, ''), ...containers.map(container => derivedDataRoot(home, custom, container))])];
	const folders = [];
	const refused = [];
	if (configured) {
		configured = path.resolve(configured);
		if (await lstat(configured)) {
			const kept = [...workspaceFolders, ...containers, home, ...roots];
			const reason = await throughLink(configured, workspaceFolders).then(link => link ? 'it is reached through a symbolic link' : refusal(configured, { containers, kept, readBinary }))
				.catch(error => `it could not be checked (${error.message})`);
			if (reason) refused.push({ path: configured, reason });
			else folders.push(configured);
		}
		return { folders, refused };
	}
	// Every root counts: the folder of a project says whose it is, and Xcode can leave one behind after a change.
	for (const root of roots) {
		const info = await lstat(root);
		if (!info) continue;
		if (!info.isDirectory()) {
			refused.push({ path: root, reason: 'it is a symbolic link or a file. Set its real path as Derived Data in Xcode' });
			continue;
		}
		const entries = await fs.readdir(root, { withFileTypes: true });
		const found = await Promise.all(entries.map(async entry => {
			// CompilationCache.noindex and ModuleCache.noindex serve every project and have no info.plist.
			if (!entry.isDirectory() && !entry.isSymbolicLink()) return;
			const folder = path.join(root, entry.name);
			if (await belongs(folder, containers, readBinary).catch(() => false) !== true) return;
			if (entry.isSymbolicLink()) return { path: folder, reason: 'it is a symbolic link' };
			const reason = await refusal(folder, { containers, kept: [...workspaceFolders, ...containers, home, ...roots], readBinary }).catch(error => `it could not be checked (${error.message})`);
			return { path: folder, reason };
		}));
		for (const item of found) {
			if (item?.reason) refused.push(item);
			else if (item) folders.push(item.path);
		}
	}
	return { folders: folders.sort(), refused };
}

/** The build databases of the folders, to ask whether a build runs. */
async function databases(folders) {
	const files = folders.flatMap(folder => DATABASES.map(name => path.join(folder, name)));
	const present = await Promise.all(files.map(file => lstat(file).then(info => info?.isFile(), () => false)));
	return files.filter((_, index) => present[index]);
}

/** Deletes a folder; the links inside go themselves, never what they name. */
const remove = folder => fs.rm(folder, { recursive: true, force: true, maxRetries: 3 });

module.exports = { derivedDataRoot, locate, databases, remove };
