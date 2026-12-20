'use strict';
// The xcodebuild and simctl arguments of a camera run, and the environment that loads the library. Names and ids are
// data: they go into argument arrays, never a shell. Only an iOS simulator is accepted: the library is never put on a
// device or into a build product.
const REFUSED = 'Simulator Camera runs an app on an iOS simulator only. Choose an iOS simulator as the destination.';

function destinationId(destination) {
	if (destination?.type !== 'iOSSimulator') {
		throw new Error(REFUSED);
	}
	const id = String(destination.id ?? '').replace(/^[a-z]+(?:simulator|device)-/i, '');
	if (!id || /[,=\s]/.test(id)) {
		throw new Error(`Unusable destination id: ${destination.id}`);
	}
	return id;
}

function baseArgs({ container, scheme, configuration, destination, derivedDataPath }) {
	const udid = destinationId(destination);
	return [
		container.kind === 'workspace' ? '-workspace' : '-project', container.path,
		'-scheme', scheme, ...(configuration ? ['-configuration', configuration] : []), '-destination', `id=${udid}`,
		...(derivedDataPath ? ['-derivedDataPath', derivedDataPath] : []),
	];
}

const buildArgs = selection => [...baseArgs(selection), 'build'];
const settingsArgs = selection => [...baseArgs(selection), '-showBuildSettings', '-json'];

/** The application target's product, refused unless it was built for the simulator. */
function parseApp(text) {
	let entries;
	try {
		entries = JSON.parse(text);
	} catch {
		throw new Error('xcodebuild -showBuildSettings did not print JSON');
	}
	const app = entries.find(entry => entry.buildSettings?.PRODUCT_TYPE === 'com.apple.product-type.application');
	if (!app) {
		throw new Error('The scheme has no application target to run.');
	}
	const settings = app.buildSettings;
	if (settings.PLATFORM_NAME !== 'iphonesimulator') {
		throw new Error(REFUSED);
	}
	return {
		appPath: `${settings.TARGET_BUILD_DIR}/${settings.FULL_PRODUCT_NAME}`,
		bundleId: settings.PRODUCT_BUNDLE_IDENTIFIER,
		name: settings.PRODUCT_NAME ?? settings.FULL_PRODUCT_NAME,
	};
}

/** What the app's process gets (kit/Runtime.m and kit/Engine.m read the RS_SIMCAM_ variables). */
function cameraEnvironment({ dylib, settings, controlPath }) {
	return {
		DYLD_INSERT_LIBRARIES: dylib,
		RS_SIMCAM_VIDEO: settings.video,
		RS_SIMCAM_LOOP: settings.loop ? '1' : '0',
		RS_SIMCAM_FPS: String(settings.fps),
		RS_SIMCAM_MIRROR: settings.mirror ? '1' : '0',
		RS_SIMCAM_ROTATION: String(settings.rotation),
		...(controlPath ? { RS_SIMCAM_CONTROL: controlPath } : {}),
	};
}

/** simctl hands on only the variables with its SIMCTL_CHILD_ prefix. Unbuffered stdout, as Xcode sets it. */
function simctlEnvironment(environment, base = process.env) {
	const prefixed = Object.fromEntries(Object.entries(environment).map(([name, value]) => [`SIMCTL_CHILD_${name}`, value]));
	return { ...(base.SIMCTL_CHILD_NSUnbufferedIO ? {} : { SIMCTL_CHILD_NSUnbufferedIO: 'YES' }), ...prefixed };
}

const launchArgs = ({ udid, bundleId }) => ['simctl', 'launch', '--console', '--terminate-running-process', udid, bundleId];
const terminateArgs = ({ udid, bundleId }) => ['simctl', 'terminate', udid, bundleId];

module.exports = { REFUSED, destinationId, buildArgs, settingsArgs, parseApp, cameraEnvironment, simctlEnvironment, launchArgs, terminateArgs };
