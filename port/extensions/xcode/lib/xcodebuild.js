'use strict';
const path = require('node:path');
const { mac, isMac, isGeneric } = require('./selection');
const { LOCKED } = require('./build-lock');

// SweetPad's generic IDs describe a platform, never a device ID or a launch destination.
const sdks = new Map([
	['iOSDevice', 'iphoneos'], ['iOSSimulator', 'iphonesimulator'],
	['watchOSDevice', 'watchos'], ['watchOSSimulator', 'watchsimulator'],
	['tvOSDevice', 'appletvos'], ['tvOSSimulator', 'appletvsimulator'],
	['visionOSDevice', 'xros'], ['visionOSSimulator', 'xrsimulator'],
	['macOS', 'macosx'], ['macCatalyst', 'macosx'],
]);
const genericPlatforms = new Map();
for (const [type, sdk] of sdks) {
	if (type === 'macCatalyst') continue;
	const platform = type.replace(/Device$/, '').replace(/Simulator$/, ' Simulator');
	const id = 'generic-' + platform.toLowerCase().replace(' ', '-');
	const name = platform === 'macOS' ? 'Any Mac' : 'Any ' + platform + ' Device';
	genericPlatforms.set(id, { platform, sdk, destination: { type: 'generic', id, name } });
}

function destinationSDK(destination) {
	return isGeneric(destination) ? genericPlatforms.get(destination.id)?.sdk : sdks.get(destination.type);
}

function destinationLabel({ name, type, id }) {
	if (type === 'generic') return genericPlatforms.get(id)?.destination.name ?? 'Generic Device';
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
	const excluded = new Set();
	let ineligible = false;
	const generic = new Map();
	for (const line of text.split('\n')) {
		if (/\b(?:ineligible|unavailable|incompatible|not compatible)\b.*destinations|destinations.*\b(?:not compatible|incompatible)\b/i.test(line)) {
			ineligible = true;
			continue;
		}
		const platform = /^\s*\{\s*platform:\s*([^,}]+)/.exec(line)?.[1].trim();
		const id = /,\s*id:\s*([^,}\s]+)/.exec(line)?.[1];
		if (!platform) continue;
		if (ineligible || /,\s*error:/.test(line)) {
			if (id) excluded.add(id.toLowerCase());
			continue;
		}
		const anyMac = platform === 'macOS' && !id && !/,\s*variant:/.test(line) && /,\s*name:\s*Any Mac\s*}/.test(line);
		if (!id && !anyMac) continue;
		if (anyMac || id.endsWith(':placeholder')) {
			const key = 'generic-' + platform.toLowerCase().replace(/^xros/, 'visionos').replace(' ', '-');
			const entry = genericPlatforms.get(key);
			if (entry) {
				generic.set(key, entry.destination);
				if (entry.platform !== 'macOS' && !entry.platform.endsWith(' Simulator')) devices.add(entry.platform + 'Device');
			}
			continue;
		}
		if (platform.endsWith(' Simulator')) {
			simulators.add(id.toLowerCase());
			continue;
		}
		if (platform !== 'macOS') {
			const type = (platform === 'xrOS' ? 'visionOS' : platform) + 'Device';
			devices.add(type);
			if (!physical.has(type)) physical.set(type, new Set());
			physical.get(type).add(id.toLowerCase());
			continue;
		}
		const variant = /,\s*variant:\s*([^,}]+)/.exec(line)?.[1].trim();
		if (variant && variant !== 'Mac Catalyst') continue;
		const type = variant ? 'macCatalyst' : 'macOS';
		hosts.set(type, mac(type));
	}
	return { macs: [...hosts.values()], simulators, devices, physical, excluded, generic: [...generic.values()] };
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
	if (isGeneric(destination)) {
		const entry = genericPlatforms.get(destination.id);
		if (!entry) throw new Error('Unknown generic Xcode destination.');
		return 'generic/platform=' + entry.platform;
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

function selectionArgs({ container, scheme, configuration, destination }, extra = []) {
	let specifier = destinationSpecifier(destination);
	// Xcode lists both native and Rosetta destinations for the same Mac, even with a variant and device ID.
	if (isMac(destination) && !extra.includes('-arch')) {
		const configured = extra.findLast(arg => arg.startsWith('ARCHS='))?.slice('ARCHS='.length).trim();
		const arch = configured ?? (process.arch === 'x64' ? 'x86_64' : process.arch);
		if (arch === 'arm64' || arch === 'x86_64') specifier += ',arch=' + arch;
	}
	return [...containerArgs(container), '-scheme', scheme, '-configuration', configuration, '-destination', specifier];
}

function buildArgs({ derivedDataPath, ...selection }, extra = []) {
	return [...selectionArgs(selection, extra), ...(derivedDataPath ? ['-derivedDataPath', derivedDataPath] : []), ...extra, 'build'];
}

function settingsArgs({ derivedDataPath, ...selection }, extra = []) {
	return [...selectionArgs(selection, extra), ...(derivedDataPath ? ['-derivedDataPath', derivedDataPath] : []), ...extra, '-showBuildSettings', '-json'];
}

// The application target of `-showBuildSettings -json`: where the .app is and what it is called.
function parseAppSettings(text) {
	let entries;
	try {
		entries = JSON.parse(text);
	} catch {
		throw new Error('xcodebuild -showBuildSettings did not print JSON');
	}
	// A companion watch app is built first; it is not the one to launch on a phone.
	const apps = entries.filter(entry => entry.buildSettings?.PRODUCT_TYPE === 'com.apple.product-type.application');
	const app = apps.find(entry => !/^watch/.test(entry.buildSettings.PLATFORM_NAME)) ?? apps[0];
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

module.exports = { destinationSDK, destinationLabel, report, containerArgs, parseList, schemeDestinations, macProduct, destinationSpecifier, selectionArgs, buildArgs, settingsArgs, parseAppSettings, firstError };
