import { expect, test } from 'bun:test';
const build = require('../lib/xcodebuild');
const selection = require('../lib/selection');
const debug = require('../lib/debug');
const diagnostics = require('../lib/diagnostics');

const dest = { type: 'macCatalyst', id: 'macCatalyst', name: 'Mac Catalyst' };
const mac = { type: 'macOS', id: 'macOS', name: 'My Mac' };
const scheme = { scheme: 'Route Kit', configuration: 'Debug', destination: dest };
const settings = {
	PRODUCT_TYPE: 'com.apple.product-type.application', CONFIGURATION: 'Debug', PLATFORM_NAME: 'macosx',
	EFFECTIVE_PLATFORM_NAME: '-maccatalyst', IS_MACCATALYST: 'YES', EXECUTABLE_NAME: 'Route Kit',
	TARGET_BUILD_DIR: '/test build/Debug-maccatalyst', EXECUTABLE_PATH: 'Route Kit.app/Contents/MacOS/Route Kit',
	FULL_PRODUCT_NAME: 'Route Kit.app', DEVELOPER_DIR: '/Applications/Selected Xcode.app/Contents/Developer',
};
const json = (...entries: any[]) => JSON.stringify(entries.map(buildSettings => ({ buildSettings })));

test('discover only compatible native and Catalyst destinations without confusing Designed for iPad', () => {
	const both = build.schemeDestinations(`
 Available destinations for the "Demo" scheme:
  { platform:macOS, arch:arm64, id:ONE, name:My Mac }
  { platform:macOS, arch:x86_64, id:ONE, name:My Mac }
  { platform:macOS, arch:arm64, variant:Mac Catalyst, id:ONE, name:My Mac }
  { platform:macOS, variant:Mac Catalyst, name:Any Mac }
  { platform:iOS, id:phone:placeholder, name:Any iOS Device }
  { platform:iOS Simulator, id:sim:placeholder, name:Any iOS Simulator Device }
  { platform:iOS Simulator, id:PHONE-SIM, name:iPhone }
 Ineligible destinations for the "Demo" scheme:
  { platform:iOS Simulator, id:INELIGIBLE, name:Older iPhone }
	`);
	expect(both.macs).toEqual([mac, dest]);
	expect([...both.simulators]).toEqual(['phone-sim']);
	expect([...both.devices]).toEqual(['iOSDevice']);
	expect(build.schemeDestinations(`
 Destinations compatible with the "Demo" scheme:
  { platform:macOS, arch:arm64, variant:Designed for [iPad,iPhone], id:ONE, name:My Mac }
  { platform:macOS, arch:arm64, variant:Mac Catalyst, id:ONE, name:My Mac }
 Ineligible destinations for the "Demo" scheme:
  { platform:macOS, arch:arm64, id:ONE, name:My Mac, error:macOS not available }
	`).macs).toEqual([dest]);
	expect(build.schemeDestinations('{ platform:iOS, name:My Mac }\n{ platform:macOS, name:Any Mac }').macs).toEqual([]);
});

test('Catalyst and native macOS carry distinct build, test and launch destinations', () => {
	expect(selection.normalizeDestination({ type: 'macOS', variant: 'Mac Catalyst', id: 'Mac' })).toEqual(dest);
	expect(selection.normalizeDestination({ type: 'macCatalyst' })).toEqual(dest);
	expect(build.destinationSpecifier(dest)).toBe('platform=macOS,variant=Mac Catalyst');
	expect(build.destinationSpecifier(mac)).toBe('platform=macOS');
});

test('a Catalyst debug configuration launches the actual Mac executable with scheme options and no simulator tools', async () => {
	const calls: string[][] = [];
	const run = async (file: string, args: string[]) => {
		calls.push([file, ...args]);
		return { code: 0, stdout: json({ PRODUCT_TYPE: 'com.apple.product-type.framework' }, settings) };
	};
	const options = diagnostics.fromSettings((key: string) => ({ addressSanitizer: true, mainThreadChecker: true, launchArguments: ['--demo', 'one item'], environment: { REGION: 'Pacific' } } as any)[key]);
	const config = await debug.prepareMacSession({
		selection: scheme, runner: { stream: run, capture: run }, container: { kind: 'project', path: '/w/Route Kit.xcodeproj' },
		cwd: '/w', adapterPath: '/x/lldb-dap', diagnostics: options, log() {},
	});
	expect(calls).toHaveLength(2);
	for (const call of calls) {
		expect(call[0]).toBe('xcodebuild');
		expect(call).toContain('platform=macOS,variant=Mac Catalyst,arch=' + (process.arch === 'arm64' ? 'arm64' : 'x86_64'));
		expect(call).not.toContain('-derivedDataPath');
	}
	expect(calls[0]).toContain('-enableAddressSanitizer');
	expect(config).toMatchObject({
		type: 'lldb-dap', request: 'launch', cwd: '/w', debugAdapterExecutable: '/x/lldb-dap',
		program: '/test build/Debug-maccatalyst/Route Kit.app/Contents/MacOS/Route Kit',
		args: ['--demo', 'one item'], env: { REGION: 'Pacific', DYLD_INSERT_LIBRARIES: '/Applications/Selected Xcode.app/Contents/Developer/usr/lib/libMainThreadChecker.dylib' },
	});
});

test('Mac launch rejects stale products, another platform, multiple applications and path escapes', () => {
	for (const bad of [{ PLATFORM_NAME: 'iphoneos' }, { CONFIGURATION: 'Release' }, { TARGET_BUILD_DIR: 'relative' }, { EXECUTABLE_PATH: 'Route Kit.app/../other' }, { EXECUTABLE_NAME: '../other' }, { FULL_PRODUCT_NAME: '../Other.app' }]) {
		expect(() => build.macProduct(json({ ...settings, ...bad }), scheme)).toThrow();
	}
	expect(() => build.macProduct(json(settings, settings), scheme)).toThrow();
	const native = { ...settings, IS_MACCATALYST: 'NO', EFFECTIVE_PLATFORM_NAME: '' };
	expect(() => build.macProduct(json(native), scheme)).toThrow();
	expect(() => build.macProduct(json(settings), { ...scheme, destination: mac })).toThrow();
	expect(build.macProduct(json(native), { ...scheme, destination: mac }).program).toEndWith('.app/Contents/MacOS/Route Kit');
});
