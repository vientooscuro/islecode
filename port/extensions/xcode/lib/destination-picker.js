'use strict';
const { isMac, isGeneric, mac, sameDestination } = require('./selection');
const simctl = require('./simctl');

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
function destinationName(destination) {
	if (!destination) return 'Choose Destination';
	if (isMac(destination)) return mac(destination.type).name;
	const { id, type, name } = destination;
	if (isGeneric(destination)) {
		const [, platform, simulator] = id.split('-');
		if (platform === 'macos') return 'Any Mac';
		const label = { ios: 'iOS', watchos: 'watchOS', tvos: 'tvOS', visionos: 'visionOS' }[platform];
		return label ? 'Any ' + label + (simulator ? ' Simulator' : '') + ' Device' : 'Generic Device';
	}
	if (typeof name === 'string' && name.trim() && !name.includes('/') && !/[\x00-\x1f]/.test(name)
		&& name.toLowerCase() !== id.toLowerCase() && !/^(?:[a-z]+(?:simulator|device)-)?[a-f0-9-]{20,}$/i.test(name)) return name.trim();
	return type.replace(/(Device|Simulator)$/, ' $1');
}

function item({ destination, model, runtime }) {
	const icon = deviceIcon(destination, model);
	const description = icon === 'ipad' ? runtime.replace(/^iOS\b/, 'iPadOS') : runtime;
	return { label: destinationName(destination), icon, description, simulator: destination.type.endsWith('Simulator'), destination };
}

const order = new Intl.Collator('en', { numeric: true });
const compare = (a, b) => order.compare(a.label, b.label) || order.compare(b.description, a.description)
	|| order.compare(a.destination.id, b.destination.id);

function rows(available, devices, simulators, active, recent, allowGeneric) {
	const macs = (available?.macs ?? []).map(destination => item({ destination, runtime: 'macOS' }));
	const hardware = devices.filter(({ destination: { id, type } }) =>
		!available || available.devices.has(type) && (available.physical.get(type)?.has(id.toLowerCase()) ?? true)).map(item).sort(compare);
	const virtual = simulators.filter(device => !available || available.simulators.has(device.udid.toLowerCase()))
		.map(device => item({ destination: simctl.toDestination(device), runtime: device.runtime, model: device.deviceType })).sort(compare);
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

module.exports = { deviceIcon, destinationName, rows };
