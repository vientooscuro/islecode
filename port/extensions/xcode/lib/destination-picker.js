'use strict';
const { isMac, mac } = require('./selection');

function deviceIcon(destination, model) {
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
	if (typeof name === 'string' && name.trim() && !name.includes('/') && !/[\x00-\x1f]/.test(name)
		&& name.toLowerCase() !== id.toLowerCase() && !/^(?:[a-z]+(?:simulator|device)-)?[a-f0-9-]{20,}$/i.test(name)) return name.trim();
	return type.replace(/(Device|Simulator)$/, ' $1');
}

module.exports = { deviceIcon, destinationName };
