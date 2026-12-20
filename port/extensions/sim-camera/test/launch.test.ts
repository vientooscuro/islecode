import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
const launch = require('../lib/launch');

const simulator = { id: '12B1D6D9-0C7A-4CE8-9E2B-6B18F89B9C57', type: 'iOSSimulator', name: 'iPhone 17' };
const selection = { container: { kind: 'workspace', path: '/p/App.xcworkspace' }, scheme: 'App', configuration: 'Debug', destination: simulator, derivedDataPath: '/dd' };

test('a device, a Mac or a missing destination is refused before anything is built', () => {
	for (const destination of [{ id: '00008110-000A', type: 'iOSDevice' }, { id: 'mac', type: 'macOS' }, { id: 'x', type: 'watchOSSimulator' }, undefined]) {
		expect(() => launch.destinationId(destination)).toThrow(launch.REFUSED);
		expect(() => launch.buildArgs({ ...selection, destination })).toThrow(launch.REFUSED);
	}
	expect(() => launch.destinationId({ id: 'a,b', type: 'iOSSimulator' })).toThrow('Unusable destination id');
	expect(launch.destinationId({ id: 'iossimulator-ABC', type: 'iOSSimulator' })).toBe('ABC');
});

test('the build and settings arguments name the scheme, configuration and simulator', () => {
	expect(launch.buildArgs(selection)).toEqual(['-workspace', '/p/App.xcworkspace', '-scheme', 'App', '-configuration', 'Debug', '-destination', `id=${simulator.id}`, '-derivedDataPath', '/dd', 'build']);
	const project = { ...selection, container: { kind: 'project', path: '/p/App.xcodeproj' }, configuration: undefined, derivedDataPath: undefined };
	expect(launch.settingsArgs(project)).toEqual(['-project', '/p/App.xcodeproj', '-scheme', 'App', '-destination', `id=${simulator.id}`, '-showBuildSettings', '-json']);
});

test('the app is read from the build settings and refused unless it was built for the simulator', () => {
	const entry = (settings: Record<string, string>) => JSON.stringify([
		{ target: 'Widget', buildSettings: { PRODUCT_TYPE: 'com.apple.product-type.app-extension' } },
		{ target: 'App', buildSettings: { PRODUCT_TYPE: 'com.apple.product-type.application', TARGET_BUILD_DIR: '/dd/Debug-iphonesimulator', FULL_PRODUCT_NAME: 'App.app', PRODUCT_BUNDLE_IDENTIFIER: 'com.example.app', PRODUCT_NAME: 'App', PLATFORM_NAME: 'iphonesimulator', ...settings } },
	]);
	expect(launch.parseApp(entry({}))).toEqual({ appPath: '/dd/Debug-iphonesimulator/App.app', bundleId: 'com.example.app', name: 'App' });
	expect(launch.parseApp(entry({ CONFIGURATION: 'Release' })).bundleId).toBe('com.example.app');
	expect(() => launch.parseApp(entry({ PLATFORM_NAME: 'iphoneos' }))).toThrow(launch.REFUSED);
	expect(() => launch.parseApp('[]')).toThrow('no application target');
	expect(() => launch.parseApp('nope')).toThrow('did not print JSON');
});

test('the launch environment loads the library through simctl and carries the camera settings', () => {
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
	const prefixed = launch.simctlEnvironment(environment, {});
	expect(prefixed.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES).toBe(environment.DYLD_INSERT_LIBRARIES);
	expect(prefixed.SIMCTL_CHILD_NSUnbufferedIO).toBe('YES');
	expect(Object.keys(prefixed).every(name => name.startsWith('SIMCTL_CHILD_'))).toBe(true);
	expect(launch.simctlEnvironment(environment, { SIMCTL_CHILD_NSUnbufferedIO: 'NO' }).SIMCTL_CHILD_NSUnbufferedIO).toBeUndefined();
	expect(launch.launchArgs({ udid: 'U', bundleId: 'B' })).toEqual(['simctl', 'launch', '--console', '--terminate-running-process', 'U', 'B']);
	expect(launch.terminateArgs({ udid: 'U', bundleId: 'B' })).toEqual(['simctl', 'terminate', 'U', 'B']);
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
