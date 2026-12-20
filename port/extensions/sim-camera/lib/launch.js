'use strict';
// What a camera launch passes to rscode.xcode: the variables that load and configure the library (kit/Runtime.m and
// kit/Engine.m read the RS_SIMCAM_ ones). Only an iOS simulator is accepted: the library is never put on a device or
// into a build product. rscode.xcode refuses the variables for another destination and a build for another platform.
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

module.exports = { REFUSED, destinationId, cameraEnvironment };
