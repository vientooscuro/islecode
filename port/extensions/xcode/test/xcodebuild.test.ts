import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const x = require('../lib/xcodebuild');
const fixture = (name: string) => readFileSync(`${import.meta.dir}/fixtures/${name}`, 'utf8');

test('parses -list -json of a project and of a workspace', () => {
	expect(x.parseList(fixture('xcodebuild-list-project.json'))).toEqual({ name: 'Probe', schemes: ['Probe', 'ProbePlan'], configurations: ['Debug', 'Release'], targets: ['Probe', 'ProbeTests'] });
	expect(x.parseList(fixture('xcodebuild-list-workspace.json'))).toEqual({ name: 'Probe', schemes: ['Probe', 'ProbePlan'], configurations: [], targets: [] });
});

test('parseList rejects garbage', () => {
	expect(() => x.parseList('not json')).toThrow(/xcodebuild -list/);
	expect(() => x.parseList('{}')).toThrow(/xcodebuild -list/);
});

test('container arguments', () => {
	expect(x.containerArgs({ kind: 'workspace', path: '/a/B.xcworkspace' })).toEqual(['-workspace', '/a/B.xcworkspace']);
	expect(x.containerArgs({ kind: 'project', path: '/a/B.xcodeproj' })).toEqual(['-project', '/a/B.xcodeproj']);
});

test('build settings give the app, its bundle id and executable', () => {
	expect(x.parseAppSettings(fixture('xcodebuild-showbuildsettings.json'))).toEqual({
		appPath: '/work/DD/Build/Products/Debug-iphonesimulator/Probe.app',
		bundleId: 'dev.example.Probe',
		executable: 'Probe',
		productName: 'Probe',
	});
});

test('a scheme without an application target is an error naming the scheme', () => {
	const text = JSON.stringify([{ target: 'Lib', buildSettings: { PRODUCT_TYPE: 'com.apple.product-type.framework' } }]);
	expect(() => x.parseAppSettings(text)).toThrow(/no application target/);
});

test('build arguments keep names as separate elements', () => {
	const args = x.buildArgs({ container: { kind: 'project', path: '/p/My App.xcodeproj' }, scheme: 'My App; rm -rf', configuration: 'Debug', destination: { id: 'AAAA', type: 'iOSSimulator' }, derivedDataPath: '/dd' });
	expect(args).toEqual(['-project', '/p/My App.xcodeproj', '-scheme', 'My App; rm -rf', '-configuration', 'Debug', '-destination', 'id=AAAA', '-derivedDataPath', '/dd', 'build']);
	expect(x.settingsArgs({ container: { kind: 'project', path: '/p.xcodeproj' }, scheme: 'S', configuration: 'Debug', destination: { id: 'AAAA', type: 'iOSSimulator' } })).toEqual(['-project', '/p.xcodeproj', '-scheme', 'S', '-configuration', 'Debug', '-destination', 'id=AAAA', '-showBuildSettings', '-json']);
});

test('destination specifiers', () => {
	expect(x.destinationSpecifier({ id: 'iossimulator-AAAA', type: 'iOSSimulator' })).toBe('id=AAAA');
	expect(x.destinationSpecifier({ id: 'BBBB', type: 'iOSDevice' })).toBe('id=BBBB');
	expect(x.destinationSpecifier({ id: 'My Mac', type: 'macOS' })).toBe('platform=macOS');
	expect(() => x.destinationSpecifier({ id: 'x,platform=y', type: 'iOSSimulator' })).toThrow(/destination/);
	expect(() => x.destinationSpecifier(undefined)).toThrow(/destination/);
});

test('error lines of a build log', () => {
	const lines = ['CompileSwift normal arm64', '/w/App.swift:3:5: error: cannot find x in scope', '** BUILD FAILED **', 'error: Build input file cannot be found'];
	expect(x.firstError(lines)).toBe('/w/App.swift:3:5: error: cannot find x in scope');
	expect(x.firstError(['ok'])).toBeUndefined();
});

test('only Xcode platform placeholders become generic build destinations', () => {
	const list = x.schemeDestinations(`
	{ platform:macOS, arch:arm64, variant:Mac Catalyst, id:ONE, name:My Mac }
	{ platform:iOS, id:dvtdevice-DVTiPhonePlaceholder-iphoneos:placeholder, name:Any iOS Device }
	{ platform:iOS Simulator, id:dvtdevice-DVTiOSDeviceSimulatorPlaceholder-iphonesimulator:placeholder, name:Any iOS Simulator Device }
	{ platform:watchOS, id:f:placeholder, name:Any Apple Watch }
	{ platform:tvOS, id:t:placeholder, name:Any TV }
	{ platform:xrOS Simulator, id:x:placeholder, name:Anyone }
	{ platform:Other, id:zz:placeholder, name:Unknown }
	{ platform:macOS, name:Any Mac }
	{ platform:macOS, variant:Mac Catalyst, name:Any Mac }
	Ineligible destinations for the "Demo" scheme:
	{ platform:visionOS, id:d:placeholder, name:Unavailable }`);
	expect(list.generic.map(x.destinationSpecifier)).toEqual(['generic/platform=iOS', 'generic/platform=iOS Simulator', 'generic/platform=watchOS', 'generic/platform=tvOS', 'generic/platform=visionOS Simulator', 'generic/platform=macOS']);
	expect(list.generic.map(x.destinationSDK)).toEqual(['iphoneos', 'iphonesimulator', 'watchos', 'appletvos', 'xrsimulator', 'macosx']);
	expect(list.physical.size).toBe(0);
	expect(list.macs.map(x.destinationSDK)).toEqual(['macosx']);
	expect(() => x.destinationSpecifier({ type: 'generic', id: 'generic-ios,arch=arm64' })).toThrow(/destination/);
});
