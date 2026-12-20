import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
const launch = require('../lib/launch');

test('a device, a Mac or a missing destination is refused before anything is built', () => {
	for (const destination of [{ id: '00008110-000A', type: 'iOSDevice' }, { id: 'mac', type: 'macOS' }, { id: 'x', type: 'watchOSSimulator' }, undefined]) {
		expect(() => launch.destinationId(destination)).toThrow(launch.REFUSED);
	}
	expect(() => launch.destinationId({ id: 'a,b', type: 'iOSSimulator' })).toThrow('Unusable destination id');
	expect(launch.destinationId({ id: 'iossimulator-ABC', type: 'iOSSimulator' })).toBe('ABC');
});

test('the launch environment loads the library and carries the camera settings, in names rscode.xcode accepts', () => {
	const environment = launch.cameraEnvironment({ dylib: '/store/kit/k/RSSimulatorCamera.dylib', settings: { video: '/v/face.mov', loop: false, fps: 24, mirror: true, rotation: 90 }, controlPath: '/tmp/rssc-1/control.json' });
	expect(environment).toEqual({
		DYLD_INSERT_LIBRARIES: '/store/kit/k/RSSimulatorCamera.dylib',
		RS_SIMCAM_VIDEO: '/v/face.mov',
		RS_SIMCAM_LOOP: '0',
		RS_SIMCAM_FPS: '24',
		RS_SIMCAM_MIRROR: '1',
		RS_SIMCAM_ROTATION: '90',
		RS_SIMCAM_CONTROL: '/tmp/rssc-1/control.json',
	});
	const { checkLaunchEnvironment } = require('../../xcode/lib/diagnostics');
	expect(checkLaunchEnvironment(environment)).toEqual(environment);
});

test('every variable the launch sets is one the library reads', () => {
	const kit = path.join(import.meta.dir, '..', 'kit');
	const read = new Set<string>();
	for (const file of ['Runtime.m', 'Engine.m']) {
		for (const match of fs.readFileSync(path.join(kit, file), 'utf8').matchAll(/environment\[@"(RS_SIMCAM_[A-Z]+)"\]/g)) read.add(match[1]);
	}
	const set = Object.keys(launch.cameraEnvironment({ dylib: '/d', settings: { video: '/v', loop: true, fps: 0, mirror: false, rotation: 0 }, controlPath: '/c' })).filter(name => name.startsWith('RS_SIMCAM_'));
	expect([...read].sort()).toEqual(set.sort());
});
