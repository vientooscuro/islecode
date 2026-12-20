'use strict';
const { isMac, isGeneric, mac, sameDestination } = require('./selection');
const simctl = require('./simctl');

let macVersion;

function macRuntime() {
	macVersion ??= require('node:fs/promises').readFile('/System/Library/CoreServices/SystemVersion.plist', 'utf8')
		.then(text => {
			const version = /<key>ProductVersion<\/key>\s*<string>(\d+(?:\.\d+){1,2})<\/string>/.exec(text)?.[1];
			return version ? 'macOS ' + version : 'macOS';
		}, () => 'macOS');
	return macVersion;
}

function deviceIcon(destination, model) {
	if (isGeneric(destination)) {
		const platform = destination.id.split('-')[1];
		return { macos: 'mac', watchos: 'watch', tvos: 'tv', visionos: 'vision' }[platform] ?? 'iphone';
	}
	const type = destination?.type ?? '';
	if (isMac(destination)) return 'mac';
	if (type.startsWith('watchOS')) return 'watch';
	if (type.startsWith('tvOS')) return 'tv';
	if (type.startsWith('visionOS')) return 'vision';
	return /ipad/i.test(model || destination?.name) ? 'ipad' : 'iphone';
}

// SweetPad can return the ID as a temporary label before its cache is filled.
function deviceName({ name, type, id }) {
	if (typeof name !== 'string' || name.includes('/') || /[\x00-\x1f]/.test(name)) return;
	const label = name.trim();
	if (!label || /^(?:[a-z]+(?:simulator|device)-)?[a-f0-9-]{20,}$/i.test(label)) return;
	const lower = label.toLowerCase();
	if (lower !== id.toLowerCase() && lower !== `${type}-${id}`.toLowerCase()) return label;
}

function destinationName(destination) {
	if (!destination) return 'Choose Destination';
	if (isMac(destination)) return destination.type === 'macCatalyst' ? 'My Mac (Mac Catalyst)' : mac(destination.type).name;
	const { id, type } = destination;
	if (isGeneric(destination)) {
		const [, platform, simulator] = id.split('-');
		if (platform === 'macos') return 'Any Mac';
		const label = { ios: 'iOS', watchos: 'watchOS', tvos: 'tvOS', visionos: 'visionOS' }[platform];
		return label ? 'Any ' + label + (simulator ? ' Simulator' : '') + ' Device' : 'Generic Device';
	}
	return deviceName(destination) ?? type.replace(/(Device|Simulator)$/, ' $1');
}

function item({ destination, model, runtime }) {
	const icon = deviceIcon(destination, model);
	const description = icon === 'ipad' ? runtime.replace(/^iOS\b/, 'iPadOS') : runtime;
	return { label: destinationName(destination), icon, description, simulator: destination.type.endsWith('Simulator'), destination };
}

const order = new Intl.Collator('en', { numeric: true });
const compare = (a, b) => order.compare(a.label, b.label) || order.compare(b.description, a.description)
	|| order.compare(a.destination.id, b.destination.id);

function modelOrder({ label }) {
	if (/^iPhone\b/.test(label)) return 0;
	if (/^(iPad|Apple (Watch|TV|Vision))\b/.test(label)) return 1;
	return 2;
}

const osVersion = row => row.description.slice(row.description.indexOf(' ') + 1);
function compareSimulators(a, b) {
	return order.compare(osVersion(b), osVersion(a)) || modelOrder(a) - modelOrder(b) || compare(a, b);
}

function supports(available, destination) {
	if (!available) return false;
	if (isMac(destination)) return available.macs.some(item => sameDestination(item, destination));
	if (isGeneric(destination)) return !!available.generic?.some(item => sameDestination(item, destination));
	const id = destination.id.toLowerCase();
	return destination.type.endsWith('Simulator') ? available.simulators.has(id)
		: available.devices.has(destination.type) && !!available.physical.get(destination.type)?.has(id);
}

function rows(available, devices, simulators, active, recent, allowGeneric, host = 'macOS') {
	const macs = (available?.macs ?? []).map(destination => item({ destination, runtime: host }));
	const hardware = devices.filter(({ destination }) => supports(available, destination)).map(item).sort(compare);
	const virtual = simulators.filter(device => !available || available.simulators.has(device.udid.toLowerCase()))
		.map(device => item({ destination: simctl.toDestination(device), runtime: device.runtime, model: device.deviceType })).sort(compareSimulators);
	const physical = [...macs, ...hardware];
	const all = [...physical, ...virtual];
	const result = [];
	const shown = new Set();
	function group(label, entries) {
		let first = true;
		for (const row of entries) {
			if (!row) continue;
			const key = row.destination.type + ':' + row.destination.id.toLowerCase();
			if (shown.has(key)) continue;
			shown.add(key);
			if (first) result.push({ label, separator: true });
			first = false;
			result.push({ ...row, active: sameDestination(row.destination, active) });
		}
	}
	group('Recent', recent.map(value => all.find(row => sameDestination(value, row.destination))));
	group('Devices', physical);
	group('Simulators', virtual);
	if (allowGeneric) group('Generic', (available?.generic ?? []).map(destination => item({ destination, runtime: 'Build Only' })));
	return result;
}

module.exports = { macRuntime, deviceIcon, deviceName, destinationName, rows, supports };
