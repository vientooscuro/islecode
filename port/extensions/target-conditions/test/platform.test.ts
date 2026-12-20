import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { facts, languageRange, versionTest, swiftEnv, cEnv } = require('../lib/platform');
const { parseShowBuildSettings } = require('../lib/settings');
const { parse, evaluate } = require('../lib/expr');

const load = (name: string) => Object.fromEntries(parseShowBuildSettings(readFileSync(join(import.meta.dir, 'fixtures', 'settings', `${name}.json`), 'utf8')).map((target: any) => [target.name, target]));
const simulator = load('Debug-iphonesimulator');
const device = load('Debug-iphoneos');
const known = new Set(['DEBUG', 'APP_ALPHA', 'APP_BETA', 'SIM_TOOLS', 'FEATURE_X', 'FEATURE_Y']);
const swift = (text: string, env: any) => evaluate('swift', parse('swift', text), env);

describe('platform facts', () => {
	test('simulator: iOS, the Mac\'s own architecture of several, a simulator', () => {
		expect(facts(simulator.Alpha)).toEqual({ os: 'iOS', catalyst: false, simulator: true, arch: 'arm64' });
	});

	test('device: one architecture, not a simulator', () => {
		expect(facts(device.Alpha)).toEqual({ os: 'iOS', catalyst: false, simulator: false, arch: 'arm64' });
	});

	test('without a chosen destination, whether it is a simulator and the simulator architecture are unknown', () => {
		expect(facts(simulator.Alpha, { chosenSdk: false })).toMatchObject({ os: 'iOS', simulator: undefined, arch: undefined });
		expect(facts(device.Alpha, { chosenSdk: false }).arch).toBeUndefined();
	});

	test('Mac Catalyst is iOS in a Mac Catalyst environment', () => {
		expect(facts({ ...device.Alpha, platform: 'macosx', supported: ['iphoneos', 'macosx'], tripleSuffix: '-macabi', archs: ['arm64', 'x86_64'] })).toEqual({ os: 'iOS', catalyst: true, simulator: false, arch: 'arm64' });
	});

	test('a target built for an SDK it does not support knows nothing of its platform', () => {
		expect(facts({ ...device.Alpha, supported: ['macosx'] })).toEqual({ os: undefined, catalyst: undefined, simulator: undefined, arch: undefined });
	});
});

describe('swift() and compiler()', () => {
	test('in the compiler\'s own language mode the language version is the compiler\'s', () => {
		const range = languageRange('6', '6.4.2');
		expect(versionTest('>=6.4', range)).toBe(true);
		expect(versionTest('>=6.5', range)).toBe(false);
		expect(versionTest('<6.5', range)).toBe(true);
	});

	test('Swift 5 mode on a Swift 6 compiler reports 5.10', () => {
		const range = languageRange('5', '6.4.2');
		expect(versionTest('>=5.9', range)).toBe(true);
		expect(versionTest('>=5.10', range)).toBe(true);
		expect(versionTest('>=6', range)).toBe(false);
		expect(versionTest('<6.0', range)).toBe(true);
	});

	test('an unknown compiler makes swift() unknown, a malformed test too', () => {
		expect(versionTest('>=5', languageRange('5', undefined))).toBeUndefined();
		expect(versionTest('==5', languageRange('5', '6.0'))).toBeUndefined();
	});

	test('compiler() compares the compiler version', () => {
		const env = swiftEnv(simulator.Alpha, { known, compiler: '6.4.2' });
		expect(swift('compiler(>=6.2)', env)).toBe(true);
		expect(swift('compiler(<6)', env)).toBe(false);
		expect(swift('compiler(>=6)', swiftEnv(simulator.Alpha, { known, compiler: undefined }))).toBeUndefined();
	});
});

describe('Swift environment of a target', () => {
	const alpha = swiftEnv(simulator.Alpha, { known, compiler: '6.4.2' });
	const beta = swiftEnv(device.Beta, { known, compiler: '6.4.2' });

	test('its own conditions are true, another target\'s false, unseen names unknown', () => {
		expect(swift('APP_ALPHA && SIM_TOOLS && FEATURE_X', alpha)).toBe(true);
		expect(swift('APP_BETA', alpha)).toBe(false);
		expect(swift('SOMETHING_ELSE', alpha)).toBeUndefined();
		expect(swift('APP_BETA && FEATURE_Y && !SIM_TOOLS', beta)).toBe(true);
	});

	test('os, arch and targetEnvironment', () => {
		expect(swift('os(iOS) && targetEnvironment(simulator) && arch(arm64)', alpha)).toBe(true);
		expect(swift('os(macOS) || os(visionOS) || targetEnvironment(macCatalyst)', alpha)).toBe(false);
		expect(swift('targetEnvironment(simulator)', beta)).toBe(false);
		expect(swift('os(Plan9)', alpha)).toBeUndefined();
	});

	test('canImport, hasFeature and hasAttribute stay unknown; the Apple-only facts are known', () => {
		expect(swift('canImport(UIKit)', alpha)).toBeUndefined();
		expect(swift('hasFeature(Embedded)', alpha)).toBeUndefined();
		expect(swift('_endian(little) && _runtime(_ObjC) && _pointerBitWidth(_64)', alpha)).toBe(true);
	});
});

describe('C environment of a target', () => {
	const knownMacros = new Set(['DEBUG', 'APP_ALPHA', 'APP_BETA', 'LEVEL']);
	const c = (text: string, env: any) => evaluate('c', parse('c', text), env);
	const alpha = cEnv(simulator.Alpha, { knownMacros, defines: new Set(['LOCAL']), languageId: 'objective-c' });

	test('build setting macros, with their values', () => {
		expect(c('DEBUG && APP_ALPHA && LEVEL == 2', alpha)).toBe(true);
		expect(c('defined(APP_BETA)', alpha)).toBe(false);
		expect(c('defined(FROM_A_HEADER)', alpha)).toBeUndefined();
	});

	test('a macro the file defines itself is unknown', () => {
		expect(c('defined(LOCAL)', alpha)).toBeUndefined();
	});

	test('TargetConditionals.h and the architecture', () => {
		expect(c('TARGET_OS_IPHONE && TARGET_OS_SIMULATOR && !TARGET_OS_OSX && !TARGET_OS_MACCATALYST', alpha)).toBe(true);
		expect(c('defined(__arm64__) && !defined(__x86_64__) && __OBJC__ && !defined(__cplusplus)', alpha)).toBe(true);
		const device = cEnv(load('Debug-iphoneos').Alpha, { knownMacros, defines: new Set(), languageId: 'objective-cpp' });
		expect(c('TARGET_OS_SIMULATOR', device)).toBe(false);
		expect(c('TARGET_OS_EMBEDDED && defined(__cplusplus)', device)).toBe(true);
	});

	test('without a chosen destination TARGET_OS_SIMULATOR is unknown, TARGET_OS_IOS still known', () => {
		const env = cEnv(device.Alpha, { knownMacros, defines: new Set(), languageId: 'objective-c', chosenSdk: false });
		expect(c('TARGET_OS_SIMULATOR', env)).toBeUndefined();
		expect(c('TARGET_OS_IOS', env)).toBe(true);
	});
});
