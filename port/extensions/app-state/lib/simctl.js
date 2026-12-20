'use strict';
// The booted simulators, their apps and what App State asks simctl to do. Every call is a child (xcrun simctl ...)
// with an argument array; `parse*` are pure so the tests feed them recorded output.
const { fileURLToPath } = require('node:url');
const { failure } = require('./exec');

/** "com.apple.CoreSimulator.SimRuntime.iOS-26-4" → "iOS 26.4". */
function runtimeName(id) {
	const match = /SimRuntime\.([A-Za-z]+)-([\d-]+)$/.exec(id ?? '');
	return match ? `${match[1].replace(/^xrOS$/, 'visionOS')} ${match[2].replace(/-/g, '.')}` : String(id ?? '');
}

/** The booted devices of `simctl list devices booted -j`. */
function parseDevices(json) {
	const devices = [];
	for (const [runtime, list] of Object.entries(json?.devices ?? {})) {
		for (const device of Array.isArray(list) ? list : []) {
			if (device?.state !== 'Booted' || typeof device.udid !== 'string') continue;
			devices.push({ udid: device.udid, name: String(device.name ?? device.udid), runtime: runtimeName(runtime), dataPath: typeof device.dataPath === 'string' ? device.dataPath : undefined });
		}
	}
	return devices.sort((a, b) => a.name.localeCompare(b.name) || a.runtime.localeCompare(b.runtime));
}

const toPath = url => {
	if (typeof url !== 'string' || !url) return undefined;
	const path = url.startsWith('file:') ? fileURLToPath(url) : url;
	return path.length > 1 ? path.replace(/\/+$/, '') : path;
};

/** The user apps of `simctl listapps <udid>` (converted to JSON), with their data and app group containers. */
function parseApps(json) {
	const apps = [];
	for (const [key, info] of Object.entries(json ?? {})) {
		if (!info || typeof info !== 'object' || info.ApplicationType !== 'User') continue;
		const bundleId = typeof info.CFBundleIdentifier === 'string' ? info.CFBundleIdentifier : key;
		const groups = Object.entries(info.GroupContainers ?? {}).map(([id, url]) => ({ id, path: toPath(url) })).filter(group => group.path).sort((a, b) => a.id.localeCompare(b.id));
		apps.push({
			bundleId,
			name: String(info.CFBundleDisplayName || info.CFBundleName || bundleId),
			executable: typeof info.CFBundleExecutable === 'string' ? info.CFBundleExecutable : undefined,
			version: typeof info.CFBundleShortVersionString === 'string' ? info.CFBundleShortVersionString : undefined,
			path: toPath(info.Path) ?? toPath(info.Bundle),
			data: toPath(info.DataContainer),
			groups,
		});
	}
	return apps.sort((a, b) => a.name.localeCompare(b.name) || a.bundleId.localeCompare(b.bundleId));
}

/** `defaults` addresses a preferences file by its path without ".plist", which goes through the simulator's cfprefsd. */
const domainOf = plistPath => plistPath.replace(/\.plist$/, '');

/** Why `defaults` cannot write this key, or undefined. */
function keyError(key) {
	if (typeof key !== 'string' || !key) return 'A key cannot be empty';
	// defaults reads a leading "-" as an option and silently writes nothing.
	if (key.startsWith('-')) return 'defaults cannot write a key that starts with "-"';
	return undefined;
}

/** The arguments of `xcrun` that write one key; `xml` is plist.toXml of the value. */
function defaultsWriteArgs(udid, plistPath, key, xml) {
	const error = keyError(key);
	if (error) throw new Error(error);
	return ['simctl', 'spawn', udid, 'defaults', 'write', domainOf(plistPath), key, xml];
}

function defaultsDeleteArgs(udid, plistPath, key) {
	if (typeof key === 'string' && key.startsWith('-')) throw new Error('defaults cannot delete a key that starts with "-"');
	return key === undefined ? ['simctl', 'spawn', udid, 'defaults', 'delete', domainOf(plistPath)] : ['simctl', 'spawn', udid, 'defaults', 'delete', domainOf(plistPath), key];
}

const defaultsImportArgs = (udid, plistPath, file) => ['simctl', 'spawn', udid, 'defaults', 'import', domainOf(plistPath), file];
/** Exports what cfprefsd holds for the file (newer than the file itself until it flushes): XML to stdout, or to `file`. */
const defaultsExportArgs = (udid, plistPath, file = '-') => ['simctl', 'spawn', udid, 'defaults', 'export', domainOf(plistPath), file];

class Simctl {
	/** `capture` is exec.capture; tests pass a fake. */
	constructor(capture) {
		this.capture = capture;
	}

	async run(args, options) {
		const result = await this.capture('xcrun', args, options);
		if (result.code !== 0) throw new Error(failure(result));
		return result.stdout;
	}

	async devices() {
		return parseDevices(JSON.parse(await this.run(['simctl', 'list', 'devices', 'booted', '-j'], { timeoutMs: 20000 })));
	}

	async apps(udid) {
		const text = await this.run(['simctl', 'listapps', udid], { timeoutMs: 20000 });
		const json = await this.capture('plutil', ['-convert', 'json', '-o', '-', '-'], { input: text, timeoutMs: 10000 });
		if (json.code !== 0) throw new Error(failure(json));
		return parseApps(JSON.parse(json.stdout));
	}

	/** Resolves false when the app was not running. */
	async terminate(udid, bundleId) {
		const result = await this.capture('xcrun', ['simctl', 'terminate', udid, bundleId], { timeoutMs: 20000 });
		if (result.code === 0) return true;
		if (result.code != null && !result.timedOut && /(?:found nothing to terminate|no such process|application (?:is |was )?not running)/i.test(result.stderr)) return false;
		throw new Error(failure(result));
	}

	launch(udid, bundleId) {
		return this.run(['simctl', 'launch', udid, bundleId], { timeoutMs: 60000 });
	}

	defaultsWrite(udid, plistPath, key, xml) {
		return this.run(defaultsWriteArgs(udid, plistPath, key, xml), { timeoutMs: 20000 });
	}

	defaultsDelete(udid, plistPath, key) {
		return this.run(defaultsDeleteArgs(udid, plistPath, key), { timeoutMs: 20000 });
	}

	defaultsImport(udid, plistPath, file) {
		return this.run(defaultsImportArgs(udid, plistPath, file), { timeoutMs: 20000 });
	}

	defaultsExport(udid, plistPath, file) {
		return this.run(defaultsExportArgs(udid, plistPath, file), { timeoutMs: 20000 });
	}
}

module.exports = { keyError, runtimeName, parseDevices, parseApps, domainOf, defaultsWriteArgs, defaultsDeleteArgs, defaultsImportArgs, defaultsExportArgs, Simctl };
