'use strict';

const PLATFORMS = { iOS: 'iOS', tvOS: 'tvOS', watchOS: 'watchOS', xrOS: 'visionOS', visionOS: 'visionOS' };

// com.apple.CoreSimulator.SimRuntime.iOS-27-3 -> { platform: 'iOS', label: 'iOS 27.3' }
function runtimeName(identifier) {
	const match = /SimRuntime\.([A-Za-z]+)-([\d-]+)$/.exec(identifier);
	if (!match) {
		return { platform: '', label: identifier };
	}
	const platform = PLATFORMS[match[1]] ?? match[1];
	return { platform, label: `${platform} ${match[2].replaceAll('-', '.')}` };
}

function parseDevices(text, { includeDeviceType = false } = {}) {
	const json = JSON.parse(text);
	const devices = [];
	for (const [runtime, list] of Object.entries(json.devices ?? {})) {
		const { platform, label } = runtimeName(runtime);
		for (const device of list) {
			if (device.isAvailable !== false) {
				devices.push({ udid: device.udid, name: device.name, state: device.state, runtime: label, platform,
					...(includeDeviceType && { deviceType: device.deviceTypeIdentifier }) });
			}
		}
	}
	return devices;
}

function toDestination(device) {
	return { id: device.udid, type: `${device.platform}Simulator`, name: device.name };
}

// `simctl launch` prints "<bundle id>: <pid>" on success and a multi-line error otherwise.
function parseLaunch(text) {
	const match = /^(.+): (\d+)\s*$/m.exec(text);
	if (!match) {
		throw new Error(text.split('\n').filter(line => line.trim()).slice(0, 3).join(' ').trim() || 'simctl launch failed');
	}
	return { bundleId: match[1], pid: Number(match[2]) };
}

// `output` ({ stdout, stderr } host paths) redirects the app's streams to files; without it they are discarded.
const launchArgs = (udid, bundleId, appArgs = [], output) => [
	'simctl', 'launch', '--wait-for-debugger', '--terminate-running-process',
	...(output ? [`--stdout=${output.stdout}`, `--stderr=${output.stderr}`] : []), udid, bundleId, ...appArgs,
];
const runArgs = (udid, bundleId, args) => ['simctl', 'launch', '--console', udid, bundleId, ...args];
const installArgs = (udid, appPath) => ['simctl', 'install', udid, appPath];
const bootArgs = udid => ['simctl', 'boot', udid];
const listArgs = () => ['simctl', 'list', 'devices', 'available', '-j'];

// The simulator's install service sometimes drops a request right after a boot or beside another install ("Failed to
// locate promise"); the same install succeeds a moment later. An app it cannot accept fails with another code.
const DROPPED = /domain=IXErrorDomain, code=2\)[\s\S]*promise/;

async function installApp(capture, udid, appPath, delayMs = 1000) {
	for (let attempt = 1; ; attempt++) {
		const result = await capture(installArgs(udid, appPath));
		if (attempt === 3 || result.code === 0 || result.aborted || !DROPPED.test(result.stderr)) {
			return result;
		}
		await new Promise(resolve => setTimeout(resolve, delayMs));
	}
}

module.exports = { installApp, runtimeName, parseDevices, toDestination, parseLaunch, launchArgs, runArgs, installArgs, bootArgs, listArgs };
