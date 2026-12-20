'use strict';
// Physical devices through the tools Xcode ships: devicectl lists devices and their apps and launches an app with its
// stdout and stderr bridged to ours (`process launch --console`); xctrace records os_signpost and os_log on a device into a trace
// that is exported when the recording stops. `log stream` has no device option, so os_log and signposts of a device
// are not readable live.

const osVersion = value => (value && typeof value === 'object' ? [value.major, value.minor, value.patch].filter(part => part !== undefined).join('.') : String(value ?? ''));

/** `devicectl list devices --json-output`: the paired physical devices, [{ id, name, model, os, connected }]. */
function parseDevices(text) {
	const json = JSON.parse(text);
	return (json?.result?.devices ?? [])
		.filter(device => device.visibilityClass !== 'simulators' && device.identifier)
		.map(device => {
			const properties = device.properties ?? {};
			const hardware = device.hardwareProperties ?? properties.hardware ?? {};
			const state = device.deviceProperties ?? properties.state ?? {};
			const connection = device.connectionProperties ?? properties.connection ?? {};
			const pairing = connection.pairingState ?? properties.connection?.pairingState;
			const tunnel = connection.tunnelState ?? properties.connection?.state;
			return {
				id: device.identifier, udid: hardware.udid ?? device.identifier, name: String(state.name ?? device.identifier), model: String(hardware.marketingName ?? hardware.productType ?? ''),
				os: osVersion(state.osVersionNumber), paired: pairing === undefined || pairing === 'paired', connected: tunnel !== 'unavailable',
			};
		});
}

/** `devicectl device info apps --json-output`: the apps a developer installed, [{ bundleId, name, executable }]. */
function parseApps(text) {
	const json = JSON.parse(text);
	return (json?.result?.apps ?? [])
		.filter(app => typeof app.bundleIdentifier === 'string' && validBundleId(app.bundleIdentifier) && app.hidden !== true)
		.map(app => {
			// The bundle's folder is named after the product, which is the executable's name unless a build setting renames it.
			const folder = typeof app.url === 'string' ? decodeURIComponent(app.url.replace(/\/+$/, '').split('/').pop() ?? '') : '';
			return { bundleId: app.bundleIdentifier, name: String(app.name ?? app.bundleIdentifier), executable: folder.endsWith('.app') ? folder.slice(0, -4) : undefined, developer: app.builtByDeveloper === true };
		})
		.sort((a, b) => Number(b.developer) - Number(a.developer) || a.name.localeCompare(b.name));
}

const validBundleId = id => /^[A-Za-z0-9.-]{1,255}$/.test(id);
const validDeviceId = id => /^[A-Za-z0-9-]{1,100}$/.test(id);
const validArgument = value => typeof value === 'string' && value.length <= 4096 && !value.includes('\0');

const listDevicesArgs = output => ['devicectl', 'list', 'devices', '--json-output', output, '--quiet', '--timeout', '10'];
const listAppsArgs = (device, output) => ['devicectl', 'device', 'info', 'apps', '--device', device, '--json-output', output, '--quiet', '--timeout', '10'];

/** Launches the app again with its output bridged to devicectl's stdout; `args` go to the app as launch arguments. */
function consoleLaunchArgs(device, bundleId, args = []) {
	if (!validDeviceId(device) || !validBundleId(bundleId)) throw new Error('Not a device or bundle identifier.');
	if (!args.every(validArgument)) throw new Error('A launch argument must be text without NUL characters.');
	return ['devicectl', 'device', 'process', 'launch', '--console', '--terminate-existing', '--device', device, bundleId, ...(args.length ? ['--', ...args] : [])];
}

/** An os_signpost and os_log recording of one running process on the device, until the recording is interrupted. */
function recordArgs(device, processName, output) {
	if (!validDeviceId(device)) throw new Error('Not a device identifier.');
	if (typeof processName !== 'string' || !/^[^\0\n\r]{1,255}$/.test(processName)) throw new Error('Not a process name.');
	return ['xctrace', 'record', '--device', device, '--instrument', 'os_signpost', '--instrument', 'os_log', '--attach', processName, '--output', output, '--no-prompt'];
}

const exportArgs = (trace, xpath, output) => ['xctrace', 'export', '--input', trace, '--xpath', xpath, '--output', output];

module.exports = { parseDevices, parseApps, validBundleId, validDeviceId, listDevicesArgs, listAppsArgs, consoleLaunchArgs, recordArgs, exportArgs };
