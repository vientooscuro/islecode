import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { expand, words, defineFlags, parseShowBuildSettings, sdkFor, showBuildSettingsArgs, parseSwiftVersion } = require('../lib/settings');
const { readProject, schemeApp } = require('../lib/project');

// Recorded from a made-up project with two application targets, Alpha and Beta, and a test target: `xcodebuild
// -showBuildSettings -json -alltargets -configuration <Debug|Release> -sdk <iphoneos|iphonesimulator>`, cut to the
// keys the extension reads.
const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const targets = (name: string) => Object.fromEntries(parseShowBuildSettings(fixture(`settings/${name}.json`)).map((target: any) => [target.name, target]));

describe('-showBuildSettings -json', () => {
	test('each target once, though xcodebuild lists Alpha again for the test target that depends on it', () => {
		expect(parseShowBuildSettings(fixture('settings/Debug-iphoneos.json')).map((target: any) => target.name)).toEqual(['Alpha', 'JourneyAppTests', 'Beta']);
	});

	test('Swift conditions from SWIFT_ACTIVE_COMPILATION_CONDITIONS and -D in OTHER_SWIFT_FLAGS, per target', () => {
		const debug = targets('Debug-iphoneos');
		expect(debug.Alpha.swift).toEqual(['DEBUG', 'APP_ALPHA', 'FEATURE_X']);
		expect(debug.Beta.swift).toEqual(['DEBUG', 'APP_BETA', 'FEATURE_Y']);
		expect(debug.JourneyAppTests.swift).toEqual(['DEBUG']);
	});

	test('a value inherited from the project ($(inherited) DEBUG) is there in Debug and gone in Release', () => {
		const release = targets('Release-iphoneos');
		expect(release.Alpha.swift).toEqual(['APP_ALPHA', 'FEATURE_X']);
		expect(release.JourneyAppTests.swift).toEqual([]);
		expect(release.Alpha.objc).toEqual([['APP_ALPHA', '1'], ['LEVEL', '2']]);
		expect(targets('Debug-iphoneos').Alpha.objc).toEqual([['DEBUG', '1'], ['APP_ALPHA', '1'], ['LEVEL', '2']]);
	});

	test('a setting conditional on the SDK ([sdk=iphonesimulator*]) counts for the simulator only, listed once', () => {
		expect(targets('Debug-iphonesimulator').Alpha.swift).toEqual(['DEBUG', 'APP_ALPHA', 'SIM_TOOLS', 'FEATURE_X']);
		expect(targets('Debug-iphoneos').Alpha.swift).not.toContain('SIM_TOOLS');
	});

	test('platform facts per target', () => {
		const simulator = targets('Debug-iphonesimulator').Beta;
		expect(simulator).toMatchObject({ productType: 'com.apple.product-type.application', platform: 'iphonesimulator', osPrefix: 'ios', tripleSuffix: '-simulator', swiftMode: '5', archs: ['arm64', 'x86_64'], nativeArch: 'arm64', xcodeVersion: '2720' });
		expect(targets('Debug-iphoneos').Beta).toMatchObject({ platform: 'iphoneos', tripleSuffix: '', archs: ['arm64'] });
	});

	test('not JSON, or not a list, is an error', () => {
		expect(() => parseShowBuildSettings('Build settings for action build')).toThrow('did not print JSON');
		expect(() => parseShowBuildSettings('{}')).toThrow('no list');
	});

	test('references are expanded; $(inherited) and names the settings lack expand to nothing', () => {
		const settings = { SWIFT_ACTIVE_COMPILATION_CONDITIONS: '$(inherited) $(EXTRA) ${MORE} $(MISSING)', EXTRA: 'APP_X', MORE: '$(EXTRA)_PRO' };
		expect(words(expand(settings.SWIFT_ACTIVE_COMPILATION_CONDITIONS, settings))).toEqual(['APP_X', 'APP_X_PRO']);
		const [target] = parseShowBuildSettings(JSON.stringify([{ target: 'T', buildSettings: { ...settings, OTHER_SWIFT_FLAGS: '$(inherited) -D "QUOTED" -Xcc -DFOR_CLANG -Xfrontend -DNOT_ME -DLAST' } }]));
		expect(target.swift).toEqual(['APP_X', 'APP_X_PRO', 'QUOTED', 'LAST']);
	});

	test('C macros from GCC_PREPROCESSOR_DEFINITIONS and OTHER_CFLAGS, with values', () => {
		const [target] = parseShowBuildSettings(JSON.stringify([{ target: 'T', buildSettings: { GCC_PREPROCESSOR_DEFINITIONS: 'A=1 B "NAME=\\"text\\"" 9BAD=1', OTHER_CFLAGS: '-DC=0x10 -I include -DD' } }]));
		expect(target.objc).toEqual([['A', '1'], ['B', '1'], ['NAME', '"text"'], ['C', '0x10'], ['D', '1']]);
	});

	test('-D flags skip the arguments of flags meant for other tools', () => {
		expect(defineFlags('-plugin-path /x/-DNOPE -D A -DB -Xllvm -DC')).toEqual(['A', 'B']);
	});
});

describe('xcodebuild arguments and versions', () => {
	test('the SDK of each destination type of the Xcode extension', () => {
		expect(sdkFor({ type: 'iOSSimulator' })).toBe('iphonesimulator');
		expect(sdkFor({ type: 'iOSDevice' })).toBe('iphoneos');
		expect(sdkFor({ type: 'iOS' })).toBe('iphoneos');
		expect(sdkFor({ type: 'watchOSSimulator' })).toBe('watchsimulator');
		expect(sdkFor({ type: 'tvOSDevice' })).toBe('appletvos');
		expect(sdkFor({ type: 'visionOSSimulator' })).toBe('xrsimulator');
		expect(sdkFor({ type: 'macOS' })).toBe('macosx');
		expect(sdkFor({ type: 'macCatalyst' })).toBe('macosx');
		expect(sdkFor(undefined)).toBeUndefined();
	});

	test('one xcodebuild run per project, configuration and SDK for all targets', () => {
		expect(showBuildSettingsArgs('/p/App.xcodeproj', 'Debug', 'iphonesimulator')).toEqual(['-showBuildSettings', '-json', '-project', '/p/App.xcodeproj', '-alltargets', '-configuration', 'Debug', '-sdk', 'iphonesimulator']);
		expect(showBuildSettingsArgs('/p/App.xcodeproj', 'Release', undefined)).not.toContain('-sdk');
	});

	test('the compiler version of swift --version', () => {
		expect(parseSwiftVersion('swift-driver version: 1.168.6 Apple Swift version 6.4.2 (swiftlang-6.4.2.1.9 clang-2100.4.1.1)\nTarget: arm64-apple-macosx27.2.0')).toBe('6.4.2');
		expect(parseSwiftVersion('Swift version 6.0 (swift-6.0-RELEASE)')).toBe('6.0');
		expect(parseSwiftVersion('nothing')).toBeUndefined();
	});
});

describe('project.pbxproj and schemes', () => {
	test('targets with ids and product types, configurations of the project', () => {
		const project = readProject(fixture('project.pbxproj'));
		expect(project.targets).toEqual([
			{ id: '7623E4CD46D663A75A53CAC8', name: 'JourneyAppTests', productType: 'com.apple.product-type.bundle.unit-test', app: false },
			{ id: '9A5374EDF192C80BD0BDBF31', name: 'Alpha', productType: 'com.apple.product-type.application', app: true },
			{ id: 'B0000000000000000000000A', name: 'Beta', productType: 'com.apple.product-type.application', app: true },
		]);
		expect(project.configurations).toEqual(['Debug', 'Release']);
		expect(project.defaultConfiguration).toBe('Debug');
	});

	test('a quoted target name', () => {
		const text = '{\n\tobjects = {\n\t\tAA /* My App */ = {\n\t\t\tisa = PBXNativeTarget;\n\t\t\tname = "My App";\n\t\t\tproductType = "com.apple.product-type.application";\n\t\t};\n\t};\n\trootObject = BB;\n}\n';
		expect(readProject(text).targets).toEqual([{ id: 'AA', name: 'My App', productType: 'com.apple.product-type.application', app: true }]);
	});

	test('the application a scheme runs, from its LaunchAction', () => {
		const reference = (id: string, name: string, product: string) => `<BuildableReference BuildableIdentifier = "primary" BlueprintIdentifier = "${id}" BuildableName = "${product}" BlueprintName = "${name}" ReferencedContainer = "container:Sub/App.xcodeproj"></BuildableReference>`;
		const scheme = `<Scheme><BuildAction><BuildActionEntries><BuildActionEntry>${reference('K1', 'Kit', 'Kit.framework')}</BuildActionEntry><BuildActionEntry>${reference('A1', 'Alpha', 'Alpha.app')}</BuildActionEntry></BuildActionEntries></BuildAction><LaunchAction><BuildableProductRunnable>${reference('B1', 'Beta', 'Beta.app')}</BuildableProductRunnable></LaunchAction></Scheme>`;
		expect(schemeApp(scheme)).toEqual({ id: 'B1', name: 'Beta', container: 'Sub/App.xcodeproj' });
		expect(schemeApp(scheme.replace(/<LaunchAction>.*<\/LaunchAction>/, ''))).toEqual({ id: 'A1', name: 'Alpha', container: 'Sub/App.xcodeproj' });
		expect(schemeApp('<Scheme></Scheme>')).toBeUndefined();
	});
});
