'use strict';
const path = require('node:path');
const { mac, isMac } = require('./selection');
const { LOCKED } = require('./build-lock');

function destinationLabel({ name, type }) {
	if (type === 'macCatalyst') return 'My Mac (Mac Catalyst)';
	if (type === 'macOS') return 'My Mac';
	if (type.endsWith('Simulator') && name) return name;
	return type.replace(/(Simulator|Device)$/, ' $1');
}

function report(action, { container, scheme, configuration, destination }) {
	return { action, container, scheme, configuration, destination: destinationLabel(destination) };
}

function containerArgs(container) {
	return [container.kind === 'workspace' ? '-workspace' : '-project', container.path];
}

function parseList(text) {
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error('xcodebuild -list did not print JSON');
	}
	const body = json.project ?? json.workspace;
	if (!body) {
		throw new Error('xcodebuild -list printed no project or workspace');
	}
	return { name: body.name, schemes: body.schemes ?? [], configurations: body.configurations ?? [], targets: body.targets ?? [] };
}

// Xcode lists native, Catalyst, and Designed for iPad with the same host ID.
// The latter cannot run the macOS executable expected by the desktop launcher.
function schemeDestinations(text) {
	const hosts = new Map();
	const simulators = new Set();
	const devices = new Set();
	const physical = new Map();
	for (const line of text.split('\n')) {
		if (/\b(?:ineligible|unavailable|incompatible|not compatible)\b.*destinations|destinations.*\b(?:not compatible|incompatible)\b/i.test(line)) break;
		const platform = /^\s*\{\s*platform:\s*([^,}]+)/.exec(line)?.[1].trim();
		const id = /,\s*id:\s*([^,}\s]+)/.exec(line)?.[1];
		if (!platform || !id || /,\s*error:/.test(line)) continue;
		if (platform.endsWith(' Simulator')) {
			if (!id.endsWith(':placeholder')) simulators.add(id.toLowerCase());
			continue;
		}
		if (platform !== 'macOS') {
			const type = (platform === 'xrOS' ? 'visionOS' : platform) + 'Device';
			devices.add(type);
			if (!id.endsWith(':placeholder')) {
				if (!physical.has(type)) physical.set(type, new Set());
				physical.get(type).add(id.toLowerCase());
			}
			continue;
		}
		const variant = /,\s*variant:\s*([^,}]+)/.exec(line)?.[1].trim();
		if (variant && variant !== 'Mac Catalyst') continue;
		const type = variant ? 'macCatalyst' : 'macOS';
		hosts.set(type, mac(type));
	}
	return { macs: [...hosts.values()], simulators, devices, physical };
}

function macProduct(text, selection) {
	const apps = JSON.parse(text).filter(entry => entry.buildSettings?.PRODUCT_TYPE === 'com.apple.product-type.application');
	const settings = apps[0]?.buildSettings;
	const catalyst = settings?.IS_MACCATALYST === 'YES' || settings?.EFFECTIVE_PLATFORM_NAME === '-maccatalyst';
	if (apps.length !== 1 || !isMac(selection.destination) || settings.PLATFORM_NAME !== 'macosx'
		|| settings.CONFIGURATION !== selection.configuration || catalyst !== (selection.destination.type === 'macCatalyst')) {
		throw new Error('The scheme must build one application for the selected Mac destination and configuration.');
	}
	const { TARGET_BUILD_DIR: dir, FULL_PRODUCT_NAME: bundle, EXECUTABLE_NAME: binary, EXECUTABLE_PATH: executable } = settings;
	if (!dir?.startsWith('/') || !/^[^/\0]+\.app$/.test(bundle) || !binary || /[/\0]/.test(binary)
		|| binary === '.' || binary === '..' || executable !== `${bundle}/Contents/MacOS/${binary}`) {
		throw new Error('The Mac application has no valid executable in its bundle.');
	}
	return { program: path.join(dir, executable), developerDir: settings.DEVELOPER_DIR };
}

// `-destination` value of a destination: ids and names are data, a comma would add a specifier key.
function destinationSpecifier(destination) {
	if (!destination?.id || !destination.type) {
		throw new Error('No destination is chosen');
	}
	if (destination.type === 'macCatalyst') return 'platform=macOS,variant=Mac Catalyst';
	if (destination.type === 'macOS') {
		return 'platform=macOS';
	}
	const id = destination.id.replace(/^[a-z]+(?:simulator|device)-/i, '');
	if (/[,=\s]/.test(id)) {
		throw new Error(`Unusable destination id: ${destination.id}`);
	}
	return `id=${id}`;
}

function selectionArgs({ container, scheme, configuration, destination }) {
	return [...containerArgs(container), '-scheme', scheme, '-configuration', configuration, '-destination', destinationSpecifier(destination)];
}

function buildArgs({ derivedDataPath, ...selection }) {
	return [...selectionArgs(selection), ...(derivedDataPath ? ['-derivedDataPath', derivedDataPath] : []), 'build'];
}

function settingsArgs({ derivedDataPath, ...selection }) {
	return [...selectionArgs(selection), ...(derivedDataPath ? ['-derivedDataPath', derivedDataPath] : []), '-showBuildSettings', '-json'];
}

// The application target of `-showBuildSettings -json`: where the .app is and what it is called.
function parseAppSettings(text) {
	let entries;
	try {
		entries = JSON.parse(text);
	} catch {
		throw new Error('xcodebuild -showBuildSettings did not print JSON');
	}
	const app = entries.find(entry => entry.buildSettings?.PRODUCT_TYPE === 'com.apple.product-type.application');
	if (!app) {
		throw new Error('The scheme has no application target to run');
	}
	const settings = app.buildSettings;
	return {
		appPath: `${settings.TARGET_BUILD_DIR}/${settings.FULL_PRODUCT_NAME}`,
		bundleId: settings.PRODUCT_BUNDLE_IDENTIFIER,
		executable: settings.EXECUTABLE_NAME,
		productName: settings.PRODUCT_NAME,
	};
}

function firstError(lines) {
	const errors = lines.filter(line => /\berror:/.test(line));
	return errors.find(line => !LOCKED.test(line)) ?? errors[0];
}

module.exports = { destinationLabel, report, containerArgs, parseList, schemeDestinations, macProduct, destinationSpecifier, selectionArgs, buildArgs, settingsArgs, parseAppSettings, firstError };
