'use strict';
// The simulator a true rendering runs on: one device of our own per screen, created on first use and booted on demand.
// Every call is an argument array to `xcrun simctl`; nothing is built from a document.
const { capture } = require('./exec');

const TYPE_PREFIX = 'com.apple.CoreSimulator.SimDeviceType.';

async function simctl(args, options = {}) {
	const result = await capture('xcrun', ['simctl', ...args], { ...options, maxBytes: 8 * 1024 * 1024 });
	if (result.aborted) {
		throw new Error('Cancelled.');
	}
	return result;
}

function parseJson(text, what) {
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`Could not read the list of ${what}.`);
	}
}

/** The newest available iOS runtime: { identifier, version }. */
function newestRuntime(listing) {
	const versions = (listing.runtimes ?? []).filter(r => r.isAvailable && /iOS/.test(r.name ?? r.identifier) && typeof r.version === 'string');
	versions.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
	return versions[0];
}

/** Finds the device called `name`, or undefined. */
function findDevice(listing, name) {
	for (const devices of Object.values(listing.devices ?? {})) {
		const found = devices.find(device => device.name === name && device.isAvailable !== false);
		if (found) {
			return found;
		}
	}
	return undefined;
}

/** A booted simulator named `name` of the given device type: created when missing, booted when shut down. Returns its udid. */
async function ensureBooted({ name, type, signal }) {
	const devices = parseJson((await simctl(['list', 'devices', '-j'], { signal })).stdout, 'simulators');
	let device = findDevice(devices, name);
	if (!device) {
		const runtimes = parseJson((await simctl(['list', 'runtimes', '-j'], { signal })).stdout, 'runtimes');
		const runtime = newestRuntime(runtimes);
		if (!runtime) {
			throw new Error('No iOS simulator runtime is installed.');
		}
		const created = await simctl(['create', name, `${TYPE_PREFIX}${type}`, runtime.identifier], { signal });
		const udid = created.stdout.trim();
		if (created.code !== 0 || !/^[0-9A-F-]{36}$/i.test(udid)) {
			throw new Error(`Could not create the simulator "${name}": ${created.stderr.trim().slice(0, 300) || created.stdout.trim().slice(0, 300)}`);
		}
		device = { udid, state: 'Shutdown' };
	}
	if (device.state !== 'Booted') {
		const boot = await simctl(['boot', device.udid], { signal });
		if (boot.code !== 0 && !/current state: Booted/i.test(boot.stderr)) {
			throw new Error(`Could not boot the simulator: ${boot.stderr.trim().slice(0, 300)}`);
		}
	}
	const ready = await simctl(['bootstatus', device.udid], { signal });
	if (ready.code !== 0) {
		throw new Error('The simulator did not finish booting.');
	}
	return device.udid;
}

async function shutdown(udid) {
	await simctl(['shutdown', udid]);
}

async function deleteDevice(udid) {
	await simctl(['shutdown', udid]);
	await simctl(['delete', udid]);
}

module.exports = { ensureBooted, shutdown, deleteDevice, simctl, newestRuntime, findDevice };
