'use strict';
// Pure readers of the tools' output and of the project's small files. Nothing here spawns or reads the disk.

/** `xcodebuild -version`: "Xcode 27.2\nBuild version 27B52". */
function xcodebuildVersion(text) {
	const version = /^Xcode (\S+)/m.exec(text ?? '')?.[1];
	const build = /^Build version (\S+)/m.exec(text ?? '')?.[1];
	return version ? { version, build } : undefined;
}

/** `pkgutil --pkg-info=<id>`: the `version:` field, or undefined for "No receipt". */
function pkgInfo(text) {
	const version = /^version: (\S+)/m.exec(text ?? '')?.[1];
	return version ? { version } : undefined;
}

/** Numeric parts of a dotted version; non-numeric parts stop the list. */
function versionParts(text) {
	const parts = [];
	for (const part of String(text ?? '').split('.')) {
		if (!/^\d+$/.test(part)) break;
		parts.push(Number(part));
	}
	return parts;
}

function compareVersions(a, b) {
	const [x, y] = [versionParts(a), versionParts(b)];
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const d = (x[i] ?? 0) - (y[i] ?? 0);
		if (d) return Math.sign(d);
	}
	return 0;
}

/** "27.2.1" -> "27.2"; a package version such as 26.2.0.0.1.1764812424 keeps its first two parts as well. */
function majorMinor(text) {
	const [major, minor = 0] = versionParts(text);
	return major === undefined ? undefined : `${major}.${minor}`;
}

/** `xcrun simctl list runtimes -j`: the iOS runtimes, without the device type lists. */
function simulatorRuntimes(text) {
	let listing;
	try {
		listing = JSON.parse(text);
	} catch {
		return undefined;
	}
	return (listing?.runtimes ?? [])
		.filter(runtime => (runtime.platform ?? (/^iOS\b/.test(runtime.name ?? '') ? 'iOS' : '')) === 'iOS' && typeof runtime.version === 'string')
		.map(runtime => ({ name: runtime.name, version: runtime.version, build: runtime.buildversion, identifier: runtime.identifier, available: runtime.isAvailable !== false, error: runtime.availabilityError }))
		.sort((a, b) => compareVersions(a.version, b.version));
}

/** `xcodebuild -showsdks -json`: the version of the iOS simulator SDK the selected Xcode builds with. */
function simulatorSdk(text) {
	try {
		const sdks = JSON.parse(text);
		const sdk = sdks.filter(item => item.platform === 'iphonesimulator').sort((a, b) => compareVersions(b.sdkVersion, a.sdkVersion))[0];
		return sdk ? { version: sdk.sdkVersion ?? sdk.platformVersion, name: sdk.displayName } : undefined;
	} catch {
		return undefined;
	}
}

/** `df -kP a b`: one row per argument, in order. The mount point may contain spaces; the five numeric columns may not. */
function diskFree(text) {
	const rows = [];
	for (const line of String(text ?? '').split('\n').slice(1)) {
		const match = /^(.*?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/.exec(line.trimEnd());
		if (match) rows.push({ filesystem: match[1], totalKB: Number(match[2]), usedKB: Number(match[3]), freeKB: Number(match[4]), capacity: Number(match[5]), mount: match[6] });
	}
	return rows;
}

/** `du -sk a b`: KiB per path. */
function diskUsage(text) {
	const sizes = new Map();
	for (const line of String(text ?? '').split('\n')) {
		const match = /^(\d+)\t(.+)$/.exec(line);
		if (match) sizes.set(match[2], Number(match[1]));
	}
	return sizes;
}

/** The top-level `PODS:` entries of a Podfile.lock or Manifest.lock: name -> version. */
function lockedPods(text) {
	const pods = new Map();
	let inPods = false;
	for (const line of String(text ?? '').split('\n')) {
		if (/^\S/.test(line)) inPods = line.startsWith('PODS:');
		else if (inPods) {
			const match = /^ {2}- "?([^\s"(]+) \(([^)]+)\)/.exec(line);
			if (match) pods.set(match[1], match[2]);
		}
	}
	return pods;
}

function podfileChecksum(text) {
	return /^PODFILE CHECKSUM: ([0-9a-f]{40})/m.exec(text ?? '')?.[1];
}

function cocoapodsVersion(text) {
	return /^COCOAPODS: (\S+)/m.exec(text ?? '')?.[1];
}

/** Pods whose version differs between the two locks, or that only one of them has. */
function podDifferences(podfileLock, manifestLock) {
	const [wanted, installed] = [lockedPods(podfileLock), lockedPods(manifestLock)];
	const names = [...new Set([...wanted.keys(), ...installed.keys()])].sort();
	return names.filter(name => wanted.get(name) !== installed.get(name)).map(name => ({ name, wanted: wanted.get(name), installed: installed.get(name) }));
}

/** Whether a Gemfile asks for cocoapods (a `gem 'cocoapods'` line, comments aside). */
function gemfileListsCocoapods(text) {
	return /^\s*gem\s+['"]cocoapods['"]/m.test(String(text ?? ''));
}

/** Whether a Gemfile belongs to an Apple project: it asks for cocoapods, fastlane or xcodeproj. */
function gemfileIsApple(text) {
	return /^\s*gem\s+['"](cocoapods|fastlane|xcodeproj)['"]/m.test(String(text ?? ''));
}

/** Package.resolved, versions 1 to 3: the pins as { identity, location, version }. */
function packagePins(text) {
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		return undefined;
	}
	const pins = data?.pins ?? data?.object?.pins ?? [];
	return pins.map(pin => {
		const location = pin.location ?? pin.repositoryURL ?? '';
		const identity = (pin.identity ?? lastComponent(location) ?? pin.package ?? '').toLowerCase();
		return { identity, location, version: pin.state?.version ?? pin.state?.branch ?? pin.state?.revision?.slice(0, 7) };
	});
}

function lastComponent(location) {
	const name = String(location).replace(/\/+$/, '').split('/').pop();
	return name ? name.replace(/\.git$/, '') : undefined;
}

/** Pins with no checkout folder. Xcode names a checkout after the URL's last component, SwiftPM after the identity. */
function missingCheckouts(pins, checkoutNames) {
	const present = new Set(checkoutNames.map(name => name.toLowerCase()));
	return pins.filter(pin => !present.has(pin.identity) && !present.has(String(lastComponent(pin.location) ?? '').toLowerCase()));
}

/** The minimum iOS version the project declares: the build settings, the Podfile's platform, Package.swift. */
function deploymentTargets({ buildSettings = '', podfile = '', packageSwift = '' }) {
	const found = [];
	for (const match of buildSettings.matchAll(/IPHONEOS_DEPLOYMENT_TARGET = "?(\d+(?:\.\d+)*)/g)) found.push(match[1]);
	const pod = /^\s*platform\s+:ios\s*,\s*['"](\d+(?:\.\d+)*)['"]/m.exec(podfile);
	if (pod) found.push(pod[1]);
	const spm = /\.iOS\(\s*(?:\.v(\d+)(?:_(\d+))?|"(\d+(?:\.\d+)*)")/.exec(packageSwift);
	if (spm) found.push(spm[3] ?? (spm[2] ? `${spm[1]}.${spm[2]}` : spm[1]));
	if (!found.length) return undefined;
	const sorted = [...new Set(found)].sort(compareVersions);
	return { minimum: sorted[0], maximum: sorted[sorted.length - 1] };
}

/** Whether a .gitattributes routes any path through the LFS filter. */
function usesLfs(gitattributes) {
	return String(gitattributes ?? '').split('\n').some(line => !line.trim().startsWith('#') && /\bfilter=lfs\b/.test(line));
}

/** `git lfs ls-files`: "<oid> * path" for a downloaded object, "<oid> - path" for a pointer still in the checkout. */
function lfsPointers(text) {
	const pointers = [];
	for (const line of String(text ?? '').split('\n')) {
		const match = /^[0-9a-f]+ (-) (.+)$/.exec(line);
		if (match) pointers.push(match[2]);
	}
	return pointers;
}

/** `git rev-parse --path-format=absolute --git-dir --git-common-dir --show-toplevel`. */
function gitDirs(text) {
	const [gitDir, commonDir, topLevel] = String(text ?? '').split('\n').map(line => line.trim());
	return gitDir && commonDir && topLevel ? { gitDir, commonDir, topLevel, linked: gitDir !== commonDir } : undefined;
}

/** `git worktree list --porcelain`: the main worktree comes first. */
function worktrees(text) {
	const list = [];
	for (const block of String(text ?? '').split(/\n\s*\n/)) {
		const fields = {};
		for (const line of block.split('\n')) {
			const space = line.indexOf(' ');
			if (line) fields[space === -1 ? line : line.slice(0, space)] = space === -1 ? true : line.slice(space + 1);
		}
		if (typeof fields.worktree === 'string') list.push({ path: fields.worktree, branch: typeof fields.branch === 'string' ? fields.branch.replace(/^refs\/heads\//, '') : undefined, bare: !!fields.bare, prunable: !!fields.prunable });
	}
	return list;
}

module.exports = {
	xcodebuildVersion, pkgInfo, versionParts, compareVersions, majorMinor, simulatorRuntimes, simulatorSdk, diskFree, diskUsage,
	lockedPods, podfileChecksum, cocoapodsVersion, podDifferences, gemfileListsCocoapods, gemfileIsApple, packagePins, missingCheckouts,
	deploymentTargets, usesLfs, lfsPointers, gitDirs, worktrees,
};
