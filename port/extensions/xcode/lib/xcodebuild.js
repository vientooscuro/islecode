'use strict';
const { LOCKED } = require('./build-lock');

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

// `-destination` value of a destination: ids and names are data, a comma would add a specifier key.
function destinationSpecifier(destination) {
	if (!destination?.id || !destination.type) {
		throw new Error('No destination is chosen');
	}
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

module.exports = { containerArgs, parseList, destinationSpecifier, selectionArgs, buildArgs, settingsArgs, parseAppSettings, firstError };
