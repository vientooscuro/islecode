'use strict';

const TYPES = { iOS: 'iOSDevice', watchOS: 'watchOSDevice', tvOS: 'tvOSDevice', visionOS: 'visionOSDevice', xrOS: 'visionOSDevice' };

const version = value => (value && typeof value === 'object' ? [value.major, value.minor, value.patch].filter(part => part !== undefined).join('.') : (value ?? ''));

// `devicectl list devices --json-output` (jsonVersion 6) carries every field twice: the deprecated
// hardwareProperties/deviceProperties/connectionProperties and the `properties` dictionary that replaces them. The
// deprecated ones are read first, then the new ones, and every one is optional so a newer Xcode that drops a field
// degrades the label, not the command. The list holds the simulators too (visibilityClass "simulators"): they are
// chosen through simctl, not here.
function parseDevices(text) {
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error('devicectl did not print JSON');
	}
	return (json.result?.devices ?? [])
		.filter(device => device.visibilityClass !== 'simulators')
		.map(device => {
			const hardware = device.hardwareProperties ?? device.properties?.hardware ?? {};
			const connection = device.connectionProperties ?? device.properties?.connection ?? {};
			const state = device.deviceProperties ?? device.properties?.state ?? {};
			const now = device.properties ?? {};
			return {
				id: device.identifier,
				udid: hardware.udid ?? now.hardware?.udid,
				name: state.name ?? now.state?.name ?? device.identifier,
				platform: hardware.platform ?? now.hardware?.platform ?? '',
				model: hardware.marketingName ?? now.hardware?.marketingName ?? '',
				osVersion: version(state.osVersionNumber ?? now.software?.osVersionNumber),
				pairingState: connection.pairingState ?? now.connection?.pairingState ?? 'unknown',
				connection: connection.tunnelState ?? now.connection?.state ?? 'unknown',
				transport: connection.transportType ?? now.connection?.transportType ?? '',
				developerMode: state.developerModeStatus ?? now.state?.developerModeStatus ?? '',
			};
		});
}

// The destination of a device is its UDID, which is what xcodebuild and lldb take; the CoreDevice identifier is
// devicectl's alone.
function toDestination(device) {
	if (!Object.hasOwn(TYPES, device.platform)) return;
	return { id: device.udid ?? device.id, type: TYPES[device.platform], name: device.name };
}

// Whether a device can take an app now, and the reason when it cannot.
function readiness(device) {
	if (device.pairingState !== 'paired') {
		return { ready: false, note: 'Not paired. Use Pair Device' };
	}
	if (device.connection === 'unavailable') {
		return { ready: false, note: 'Not connected' };
	}
	if (device.developerMode === 'disabled') {
		return { ready: false, note: 'Developer Mode is off' };
	}
	return { ready: true, note: device.connection === 'connected' ? 'Connected' : 'Available over the network' };
}

const listArgs = output => ['devicectl', 'list', 'devices', '--json-output', output, '--quiet', '--timeout', '10'];
const pairArgs = device => ['devicectl', 'manage', 'pair', '--device', device];

module.exports = { parseDevices, toDestination, readiness, listArgs, pairArgs };
