'use strict';

const isMac = destination => destination?.type === 'macOS' || destination?.type === 'macCatalyst';
const isGeneric = destination => destination?.type === 'generic';
const mac = type => ({ type, id: type, name: type === 'macCatalyst' ? 'Mac Catalyst' : 'My Mac' });

// sweetpad.build.destination is { id, type }; the picker of SweetPad writes ids as "iossimulator-<udid>".
function normalizeDestination(value) {
	if (value?.type === 'macCatalyst' || (value?.type === 'macOS' && value.variant === 'Mac Catalyst')) return mac('macCatalyst');
	if (value?.type === 'macOS' && !value.id) return mac('macOS');
	if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !value.id || typeof value.type !== 'string') {
		return undefined;
	}
	if (isGeneric(value)) {
		const id = value.id.toLowerCase().replace(/\s+/g, '-');
		return { type: value.type, id: id.startsWith('generic-') ? id : 'generic-' + id, ...(value.name && { name: value.name }) };
	}
	const normalized = { id: value.id.replace(/^[a-z]+(?:simulator|device)-/i, ''), type: value.type };
	return value.name ? { ...normalized, name: value.name } : normalized;
}

function sameDestination(a, b) {
	return a?.type === b?.type && (isMac(a) || a?.id?.toLowerCase() === b?.id?.toLowerCase());
}

const text = value => (typeof value === 'string' && value ? value : undefined);

// Settings first, then what the user chose before (workspaceState). `missing` lists what must be asked.
function pick({ settings, remembered, container }) {
	const known = name => (container.schemes.length === 0 || container.schemes.includes(name) ? name : undefined);
	const scheme = known(text(settings.scheme)) ?? known(text(remembered.scheme)) ?? (container.schemes.length === 1 ? container.schemes[0] : undefined);
	const configuration = text(settings.configuration) ?? text(remembered.configuration) ?? (container.configurations.includes('Debug') || container.configurations.length === 0 ? 'Debug' : container.configurations[0]);
	const destination = normalizeDestination(settings.destination) ?? normalizeDestination(remembered.destination);
	const missing = [scheme ? undefined : 'scheme', destination ? undefined : 'destination'].filter(Boolean);
	return { scheme, configuration, destination, missing };
}

module.exports = { pick, normalizeDestination, sameDestination, mac, isMac, isGeneric };
