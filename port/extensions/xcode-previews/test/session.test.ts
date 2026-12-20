import { beforeAll, expect, test } from 'bun:test';
const { firstCompilerError } = require('../lib/session');
const build = require('../lib/build');

beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

test('the compiler error carries file and line', () => {
	const lines = ['CompileSwift normal arm64', '/w/App/Card.swift:12:9: error: cannot find "x" in scope', '/w/App/Card.swift:13:9: error: second'];
	expect(firstCompilerError(lines)).toEqual({ file: '/w/App/Card.swift', line: 12, message: 'cannot find "x" in scope' });
	expect(firstCompilerError(['error: no such module'])).toEqual({ message: 'no such module' });
	expect(firstCompilerError(['fine'])).toBeUndefined();
});

test('build arguments are an array and refuse a hostile destination id', () => {
	const selection = { container: { kind: 'project', path: '/w/A.xcodeproj' }, scheme: 'A B', configuration: 'Debug', destination: { id: 'iossimulator-AAAA-1111', type: 'iOSSimulator' }, derivedDataPath: '/d' };
	expect(build.buildArgs(selection)).toEqual(['-project', '/w/A.xcodeproj', '-scheme', 'A B', '-configuration', 'Debug', '-destination', 'id=AAAA-1111', '-derivedDataPath', '/d', 'build']);
	expect(() => build.buildArgs({ ...selection, destination: { id: 'x,platform=macOS' } })).toThrow();
	expect(() => build.buildArgs({ ...selection, configuration: 'Release' })).toThrow('Debug');
	expect(() => build.settingsArgs({ ...selection, destination: { id: 'U', type: 'tvOSSimulator' } })).toThrow('iOS');
});

test('the launch environment reaches the app through SIMCTL_CHILD_', () => {
	const env = build.launchEnvironment({ dylib: '/k.dylib', mode: 'host', socketPath: '/s', token: 't', crashPath: '/c' });
	expect(Object.keys(env).every(key => key.startsWith('SIMCTL_CHILD_'))).toBe(true);
	expect(env.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES).toBe('/k.dylib');
	expect(build.launchEnvironment({ mode: 'inspect', crashPath: '/c' })).not.toHaveProperty('SIMCTL_CHILD_RSPREVIEW_CRASH');
	expect(build.launchArgs({ udid: 'U', bundleId: 'b.c', stderrPath: '/e' })).toEqual(['simctl', 'launch', '--terminate-running-process', '--stderr=/e', 'U', 'b.c']);
});

test('the app is the application target of the build settings', () => {
	const text = JSON.stringify([{ buildSettings: { PRODUCT_TYPE: 'com.apple.product-type.bundle.unit-test' } }, { buildSettings: { PRODUCT_TYPE: 'com.apple.product-type.application', PLATFORM_NAME: 'iphonesimulator', CONFIGURATION: 'Debug', TARGET_BUILD_DIR: '/b', FULL_PRODUCT_NAME: 'A.app', PRODUCT_BUNDLE_IDENTIFIER: 'x.y', EXECUTABLE_NAME: 'A' } }]);
	expect(build.parseApp(text)).toMatchObject({ appPath: '/b/A.app', bundleId: 'x.y', executable: 'A' });
	expect(() => build.parseApp(text.replace('iphonesimulator', 'iphoneos'))).toThrow('iOS');
	expect(() => build.parseApp(text.replace('Debug', 'Release'))).toThrow('Debug');
	expect(() => build.parseApp('[]')).toThrow('no application target');
});
