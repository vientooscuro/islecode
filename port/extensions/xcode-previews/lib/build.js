'use strict';
// The xcodebuild arguments the previews need, from the selection rscode.xcode returns. Names and ids are data: they
// go into an argument array, never a shell.
function destinationId(destination) {
	const id = String(destination?.id ?? '').replace(/^[a-z]+(?:simulator|device)-/i, '');
	if (!id || /[,=\s]/.test(id)) {
		throw new Error(`Unusable destination id: ${destination?.id}`);
	}
	return id;
}

function validateSelection({ configuration, destination }) {
	if (configuration !== 'Debug' || destination?.type !== 'iOSSimulator') {
		throw new Error('Choose the Debug configuration and an iOS simulator.');
	}
	return destinationId(destination);
}

function baseArgs({ container, scheme, configuration, destination, derivedDataPath }) {
	const udid = validateSelection({ configuration, destination });
	return [
		container.kind === 'workspace' ? '-workspace' : '-project', container.path,
		'-scheme', scheme, '-configuration', configuration, '-destination', `id=${udid}`,
		...(derivedDataPath ? ['-derivedDataPath', derivedDataPath] : []),
	];
}

const buildArgs = selection => [...baseArgs(selection), 'build'];
const settingsArgs = selection => [...baseArgs(selection), '-showBuildSettings', '-json'];

/** The application target's product: where the .app is, its bundle id and executable. */
function parseApp(text) {
	let entries;
	try {
		entries = JSON.parse(text);
	} catch {
		throw new Error('xcodebuild -showBuildSettings did not print JSON');
	}
	const app = entries.find(entry => entry.buildSettings?.PRODUCT_TYPE === 'com.apple.product-type.application');
	if (!app) {
		throw new Error('The scheme has no application target to host a preview.');
	}
	const settings = app.buildSettings;
	if (settings.CONFIGURATION !== 'Debug' || settings.PLATFORM_NAME !== 'iphonesimulator') {
		throw new Error('The application must be a Debug build for the iOS simulator.');
	}
	return {
		appPath: `${settings.TARGET_BUILD_DIR}/${settings.FULL_PRODUCT_NAME}`,
		bundleId: settings.PRODUCT_BUNDLE_IDENTIFIER,
		executable: settings.EXECUTABLE_NAME,
		debugDylib: settings.ENABLE_DEBUG_DYLIB === 'YES' ? `${settings.TARGET_BUILD_DIR}/${settings.FULL_PRODUCT_NAME}/${settings.EXECUTABLE_NAME}.debug.dylib` : undefined,
	};
}

/** Environment of `simctl launch`: SIMCTL_CHILD_ makes simctl pass the variable to the app, not to itself. */
function launchEnvironment({ dylib, mode, socketPath, token, crashPath }) {
	return {
		SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: dylib,
		SIMCTL_CHILD_RSPREVIEW_MODE: mode,
		SIMCTL_CHILD_RSPREVIEW_SOCKET: socketPath,
		SIMCTL_CHILD_RSPREVIEW_TOKEN: token,
		...(mode === 'host' && crashPath ? { SIMCTL_CHILD_RSPREVIEW_CRASH: crashPath } : {}),
	};
}

const launchArgs = ({ udid, bundleId, stderrPath }) => ['simctl', 'launch', '--terminate-running-process', `--stderr=${stderrPath}`, udid, bundleId];

module.exports = { destinationId, validateSelection, buildArgs, settingsArgs, parseApp, launchEnvironment, launchArgs };
