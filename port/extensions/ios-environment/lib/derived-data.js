'use strict';
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_LOCATION = path.join(os.homedir(), 'Library/Developer/Xcode/DerivedData');
const DAY_MS = 24 * 60 * 60 * 1000;
// "<Name>-<28 letters>": a project's folder. ModuleCache.noindex and other shared caches never match.
const PROJECT_FOLDER = /^.+-[a-z]{28}$/;

/** Xcode's folder suffix for a workspace or project path: the MD5 digest as two base-26 numbers of 14 letters. */
function pathHash(containerPath) {
	const digest = crypto.createHash('md5').update(containerPath).digest();
	let result = '';
	for (const offset of [0, 8]) {
		let value = digest.readBigUInt64BE(offset);
		const letters = [];
		for (let i = 0; i < 14; i++) {
			letters.unshift(String.fromCharCode(97 + Number(value % 26n)));
			value /= 26n;
		}
		result += letters.join('');
	}
	return result;
}

/** Xcode's IDECustomDerivedDataLocation; a relative one (Xcode's "Relative" style) sits next to the container. */
function location(customLocation, containerPath) {
	if (!customLocation) return DEFAULT_LOCATION;
	if (path.isAbsolute(customLocation)) return customLocation;
	return containerPath ? path.resolve(path.dirname(containerPath), customLocation) : DEFAULT_LOCATION;
}

/** The project's folder: the configured build folder when there is one, else Xcode's hashed name in `root`. */
function projectFolder(containerPath, root, configured) {
	if (configured) return configured;
	if (!containerPath) return undefined;
	const name = path.basename(containerPath).replace(/\.(xcworkspace|xcodeproj)$/, '').replace(/\s/g, '_');
	return path.join(root, `${name}-${pathHash(containerPath)}`);
}

/** Project folders in DerivedData last used `days` or more days ago, oldest first. `entries`: { name, mtimeMs }. */
function olderThan(entries, days, now = Date.now(), keep = []) {
	const cutoff = now - days * DAY_MS;
	return entries
		.filter(entry => PROJECT_FOLDER.test(entry.name) && entry.mtimeMs <= cutoff && !keep.includes(entry.name))
		.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

/** Refuses a folder whose removal would take the workspace, the home folder or the disk with it. */
function safeToClean(folder, { root, home = os.homedir() } = {}) {
	if (!folder || !path.isAbsolute(folder)) return false;
	const target = path.resolve(folder);
	const contains = (outer, inner) => inner === outer || inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);
	for (const protectedPath of [root, home].filter(Boolean).map(item => path.resolve(item))) {
		if (contains(target, protectedPath)) return false;
	}
	return target !== path.parse(target).root;
}

/** KiB, as df -k and du -k count, in decimal units as Finder shows them. */
function formatSize(kib) {
	if (kib === undefined) return 'unknown';
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	let value = kib * 1024;
	let unit = 0;
	while (value >= 1000 && unit < units.length - 1) {
		value /= 1000;
		unit++;
	}
	return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const gigabytes = kib => (kib * 1024) / 1e9;

module.exports = { DEFAULT_LOCATION, PROJECT_FOLDER, pathHash, location, projectFolder, olderThan, safeToClean, formatSize, gigabytes };
