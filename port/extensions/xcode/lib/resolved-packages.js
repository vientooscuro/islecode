'use strict';
const { packageName } = require('./pbxproj');

const string = value => typeof value === 'string' ? value.trim() : '';

function readPins(text) {
	if (!text) return undefined;
	let file;
	try {
		file = JSON.parse(text);
	} catch {
		return undefined;
	}
	const pins = file?.version === 1 ? file.object?.pins : file?.version === 2 || file?.version === 3 ? file.pins : undefined;
	return Array.isArray(pins) ? pins : undefined;
}

// SwiftPM identifies source packages by repository basename, independent of the transport.
function resolvedPackages(packages, pins, includeTransitive = true) {
	const result = [...packages];
	const direct = new Map();
	packages.forEach((pkg, index) => {
		if (pkg.kind !== 'other') direct.set(pkg.name.toLowerCase(), index);
	});
	const seen = new Set();
	for (const pin of pins ?? []) {
		const location = string(pin?.location) || string(pin?.repositoryURL);
		const repository = packageName({ repositoryURL: location });
		const identity = (string(pin?.identity) || repository).toLowerCase();
		const state = pin?.state;
		const revision = string(state?.revision);
		const version = string(state?.version) || string(state?.branch) || revision.slice(0, 7);
		if (!identity || !version || seen.has(identity)) continue;
		seen.add(identity);

		const pinInfo = { identity, revision, version };
		const index = direct.get(identity) ?? direct.get(repository.toLowerCase());
		const name = string(pin.package) || repository || identity;
		if (index === undefined) {
			if (!includeTransitive) continue;
			result.push({ id: `pin:${identity}`, kind: 'resolved', name, location, ...pinInfo, products: [] });
		} else if (packages[index].kind === 'remote') {
			result[index] = { ...packages[index], name: string(pin.package) || packages[index].name, ...pinInfo };
		}
	}
	return result.sort((a, b) => Number(a.kind === 'other') - Number(b.kind === 'other') || a.name.localeCompare(b.name));
}

module.exports = { readPins, resolvedPackages };
