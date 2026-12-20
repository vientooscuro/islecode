'use strict';

// `devicectl list devices --json-output`: result.devices[]. The fields read here are the documented ones; every
// one is optional so a newer Xcode that drops a field degrades the label, not the command.
function parseDevices(text) {
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error('devicectl did not print JSON');
	}
	return (json.result?.devices ?? []).map(device => ({
		id: device.identifier,
		name: device.deviceProperties?.name ?? device.identifier,
		platform: device.hardwareProperties?.platform ?? '',
		pairingState: device.connectionProperties?.pairingState ?? 'unknown',
	}));
}

const listArgs = output => ['devicectl', 'list', 'devices', '--json-output', output, '--quiet'];
const pairArgs = device => ['devicectl', 'manage', 'pair', '--device', device];

module.exports = { parseDevices, listArgs, pairArgs };
