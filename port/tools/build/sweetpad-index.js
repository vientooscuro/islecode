// The derived data folder of SweetPad's build server. It prepares targets with xcodebuild while the user works, and two
// builds cannot share a folder: the second one ends with "database is locked". So it gets its own, inside the project's
// Index.noindex, where Xcode keeps its index builds: deleting the derived data, or the index alone, deletes it too.
// fetch-builtin-extensions copies this file beside SweetPad's bundle and makes the bundle write its answer to bsp.json.
'use strict';
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { homedir, userInfo } = require('node:os');
const { basename, dirname, extname, isAbsolute, join, resolve } = require('node:path');

/** Xcode's suffix of a project's folder: each half of the path's MD5 as 14 letters. */
function hashOf(path) {
	const digest = createHash('md5').update(path).digest();
	return [0, 8].map(offset => {
		let half = digest.readBigUInt64BE(offset);
		let letters = '';
		for (let i = 0; i < 14; i++) {
			letters = String.fromCharCode(97 + Number(half % 26n)) + letters;
			half /= 26n;
		}
		return letters;
	}).join('');
}

/** File > Project Settings > Derived Data, which Xcode keeps per user inside the project. */
function projectLocation(container) {
	const workspace = extname(container) === '.xcodeproj' ? join(container, 'project.xcworkspace') : container;
	try {
		const settings = readFileSync(join(workspace, 'xcuserdata', `${userInfo().username}.xcuserdatad`, 'WorkspaceSettings.xcsettings'), 'utf8');
		const value = key => new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`).exec(settings)?.[1];
		return ['AbsolutePath', 'WorkspaceRelativePath'].includes(value('DerivedDataLocationStyle')) ? value('DerivedDataCustomLocation') : undefined;
	} catch {
		return undefined;
	}
}

/** Settings > Locations > Derived Data. */
function xcodeLocation() {
	try {
		return execFileSync('/usr/bin/defaults', ['read', 'com.apple.dt.Xcode', 'IDECustomDerivedDataLocation'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
	} catch {
		return undefined;
	}
}

/** Where xcodebuild puts the derived data of `container` (an .xcodeproj or .xcworkspace) without -derivedDataPath. */
function defaultDerivedData(container, location = projectLocation(container) ?? xcodeLocation()) {
	const name = basename(container, extname(container));
	if (location && !isAbsolute(location)) {
		return resolve(dirname(container), location, name);
	}
	return join(location || join(homedir(), 'Library/Developer/Xcode/DerivedData'), `${name}-${hashOf(container)}`);
}

/** `derivedDataPath` is SweetPad's own setting, already absolute, or null. */
module.exports = (derivedDataPath, container) => join(derivedDataPath ?? defaultDerivedData(container), 'Index.noindex/SweetPad');
Object.assign(module.exports, { defaultDerivedData, projectLocation });
