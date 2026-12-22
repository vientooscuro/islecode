import { beforeAll, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

const { VALUED, actionsOf, sharedArgs, signedTargets, withDependencies, settingsArgs, takeXcconfig, xcconfig } = require('../lib/signing-build');
const { load } = require('../lib/pbxproj');
const { addTarget } = require('../lib/target-new');
const exec = require('../lib/exec');

const [APP, WIDGET] = ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'];
const CERTIFICATE = 'C3ABFA6149447DFA2D65CE68D5A4631A9F1B8AAA';
const plan = { team: 'TEAM123456', certificate: CERTIFICATE, targets: [{ setting: 'com.example.app', uuid: APP }, { setting: 'com.example.app.Widget-X', uuid: WIDGET }] };

test('the file gives each bundle id its profile and includes the user\'s own first', () => {
	expect(xcconfig({ ...plan, includes: ['/w/My Config.xcconfig'] })).toBe(`#include "/w/My Config.xcconfig"
CODE_SIGN_STYLE = Manual
DEVELOPMENT_TEAM = TEAM123456
CODE_SIGN_IDENTITY = ${CERTIFICATE}
PROVISIONING_PROFILE =
PROVISIONING_PROFILE_SPECIFIER = $(RSCODE_PROFILE_$(PRODUCT_BUNDLE_IDENTIFIER:c99extidentifier))
RSCODE_PROFILE_com_example_app = ${APP}
RSCODE_PROFILE_com_example_app_Widget_X = ${WIDGET}
`);
});

test('values that would break out of a line, and bundle ids Xcode cannot tell apart, are refused', () => {
	for (const change of [
		{ team: 'TEAM\nX = 1' }, { certificate: 'Apple Development' }, { targets: [] }, { includes: ['/a"b'] }, { includes: ['relative.xcconfig'] }, { includes: ['/a\nX = 1'] },
		{ targets: [{ setting: 'com.example.$(X)', uuid: APP }] }, { targets: [{ setting: 'com.example.app', uuid: 'Some Name' }] },
		{ targets: [{ setting: 'com.a-b', uuid: APP }, { setting: 'com.a.b', uuid: WIDGET }] },
	]) expect(() => xcconfig({ ...plan, ...change })).toThrow();
});

test('the user\'s own xcconfig is taken out of the arguments', () => {
	expect(takeXcconfig(['-quiet', '-xcconfig', '/w/a.xcconfig', 'build'])).toEqual({ args: ['-quiet', 'build'], file: '/w/a.xcconfig' });
	expect(takeXcconfig(['-quiet', 'build'])).toEqual({ args: ['-quiet', 'build'] });
});

test('a build is asked for the settings of its own action, also when a value is named like one', () => {
	const args = ['-scheme', 'build', '-configuration', 'test', '-quiet', '-allowProvisioningUpdates', '-archivePath', '/a', '-enableAddressSanitizer', 'YES', 'A=b', 'archive'];
	expect(settingsArgs(args)).toEqual(['-scheme', 'build', '-configuration', 'test', '-enableAddressSanitizer', 'YES', 'A=b', 'archive', '-showBuildSettings', '-json']);
	expect(actionsOf(args)).toEqual(['archive']);
	expect(actionsOf(['-parallel-testing-worker-count', '2', '-scmProvider', 'system', '-resultStreamPath', '/r'])).toEqual([]);
	expect(sharedArgs(['-scheme', 'S=1', '-clonedSourcePackagesDirPath', '/p', '-destination', 'id=1', 'A=b', 'build'])).toEqual(['-clonedSourcePackagesDirPath', '/p', 'A=b']);
});

// Options whose help names no value, and yet have one.
const UNNAMED = ['-authenticationKeyID', '-authenticationKeyIssuerID', '-authenticationKeyPath', '-defaultPackageRegistryURL', '-only-test-configuration', '-packageCachePath', '-packageDependencySCMToRegistryTransformation', '-packageFingerprintPolicy', '-packageSigningEntityPolicy', '-scmProvider', '-skip-test-configuration', '-test-enumeration-format', '-test-enumeration-output-path', '-test-enumeration-style', '-testLanguage', '-testPlan', '-testProductsPath', '-testRegion', '-xctestrun'];
// Options of the other uses of xcodebuild, which are no build.
const OTHER = /^-(?:architecture|checkFirst.*|convert-project|create-.*|delete.*|download.*|export.*|find-.*|import.*|localizationPath|modelCode|osVersion|platform|prepare.*|show.*)$/;

test.skipIf(process.env.RSCODE_XCODE_BUILD !== '1' || !existsSync('/usr/bin/xcodebuild'))('every option of this Xcode that names a value is known', async () => {
	const help = await exec.capture('/usr/bin/xcodebuild', ['-help'], {});
	const named = [...`${help.stdout}\n${help.stderr}`.matchAll(/^ +(-[A-Za-z][A-Za-z-]*) (?! )(<\w+>|[A-Z][A-Z_]+\b|YES\|NO|\d+|[a-zA-Z-]+\|[a-zA-Z|-]+|DMG_Path)/gm)].map(match => match[1]);
	expect(named.length).toBeGreaterThan(30);
	expect([...new Set(named)].filter(option => !OTHER.test(option) && !VALUED.has(option))).toEqual([]);
	expect(UNNAMED.filter(option => !VALUED.has(option))).toEqual([]);
}, 60000);

test('only products that carry a profile count, a UI test by its runner', () => {
	const entry = (target: string, PRODUCT_TYPE: string, more = {}) => ({ target, buildSettings: { PRODUCT_TYPE: `com.apple.product-type.${PRODUCT_TYPE}`, PRODUCT_BUNDLE_IDENTIFIER: `com.example.${target}`, PROJECT_FILE_PATH: '/w/A.xcodeproj', SRCROOT: '/w', PLATFORM_NAME: 'iphoneos', DEVELOPMENT_TEAM: 'TEAM123456', CODE_SIGN_STYLE: 'Automatic', ...more } });
	const found = signedTargets(JSON.stringify([
		entry('App', 'application', { CODE_SIGN_ENTITLEMENTS: 'App/App.entitlements' }), entry('App', 'application'), entry('Kit', 'framework'), entry('Tests', 'bundle.unit-test'), entry('UITests', 'bundle.ui-testing'),
		entry('Widget', 'app-extension', { CODE_SIGN_STYLE: 'Manual' }), entry('Watch', 'application.watchapp2'), entry('Off', 'application', { CODE_SIGNING_ALLOWED: 'NO' }),
	]));
	expect(found.map((item: any) => [item.target, item.bundleId, item.manual])).toEqual([
		['App', 'com.example.App', false], ['UITests', 'com.example.UITests.xctrunner', false], ['Widget', 'com.example.Widget', true], ['Watch', 'com.example.Watch', false],
	]);
	expect(signedTargets(JSON.stringify([entry('App', 'application', { CODE_SIGN_ENTITLEMENTS: 'App/App.entitlements' })]))[0]).toMatchObject({ team: 'TEAM123456', platform: 'iphoneos', entitlements: '/w/App/App.entitlements' });
});

const fixture = resolve(import.meta.dir, '../../../fixtures/swift/ios-groups');

function sample(folder: string) {
	cpSync(fixture, folder, { recursive: true });
	const project = join(folder, 'GroupsApp.xcodeproj');
	const file = join(project, 'project.pbxproj');
	const added = addTarget(load(readFileSync(file, 'utf8'), project), 'widget', { name: 'Widget-X', host: 'GroupsApp', layout: 'synced' });
	// Conditional settings of a target, as older projects have them.
	const old = 'CODE_SIGN_STYLE = Automatic; DEVELOPMENT_TEAM = OLDTEAM123; "CODE_SIGN_IDENTITY[sdk=iphoneos*]" = "iPhone Developer"; "PROVISIONING_PROFILE_SPECIFIER[sdk=iphoneos*]" = "Old Profile";';
	writeFileSync(file, added.text.replaceAll('CODE_SIGN_STYLE = Automatic;', old));
	for (const item of added.files) {
		mkdirSync(dirname(item.path), { recursive: true });
		writeFileSync(item.path, item.content);
	}
	return { project, file };
}

test('the extension comes with the app of a scheme', () => {
	const folder = realpathSync(mkdtempSync(join(tmpdir(), 'rscode-signing-')));
	try {
		const { project, file } = sample(folder);
		const loaded = load(readFileSync(file, 'utf8'), project);
		expect(withDependencies(loaded, ['GroupsApp']).sort()).toEqual(['GroupsApp', 'GroupsKit', 'Widget-X']);
		expect(withDependencies(loaded, ['GroupsKit'])).toEqual(['GroupsKit']);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});

// RSCODE_XCODE_BUILD=1 bun test --timeout 600000 port/extensions/xcode/test/signing-build.test.ts
// No device, account or certificate: xcodebuild only prints settings, then builds for a simulator.
test.skipIf(process.env.RSCODE_XCODE_BUILD !== '1' || !existsSync('/usr/bin/xcodebuild'))('Xcode gives a profile to the app and the extension only, over the project\'s own conditions', async () => {
	const folder = realpathSync(mkdtempSync(join(tmpdir(), 'rscode-signing-')));
	try {
		const { project, file } = sample(join(folder, 'sample'));
		const before = readFileSync(file, 'utf8');
		const [user, own] = [join(folder, 'user.xcconfig'), join(folder, 'own.xcconfig')];
		writeFileSync(user, 'MY_FLAG = from-user\nCODE_SIGN_STYLE = Automatic\n');
		writeFileSync(own, xcconfig({ ...plan, targets: [{ setting: 'dev.rscode.groups.app', uuid: APP }, { setting: 'dev.rscode.groups.app.Widget-X', uuid: WIDGET }], includes: [user] }));
		// Only a scheme takes -derivedDataPath. Without it xcodebuild writes to the user's own DerivedData, even to print settings.
		const loaded = load(before, project);
		const entries = loaded.targets.map(({ id, name }: any) => `<BuildActionEntry buildForRunning = "YES"><BuildableReference BuildableIdentifier = "primary" BlueprintIdentifier = "${id}" BuildableName = "${name}" BlueprintName = "${name}" ReferencedContainer = "container:GroupsApp.xcodeproj"></BuildableReference></BuildActionEntry>`);
		writeFileSync(join(project, 'xcshareddata/xcschemes/All.xcscheme'), `<?xml version="1.0" encoding="UTF-8"?><Scheme version = "1.7"><BuildAction><BuildActionEntries>${entries.join('')}</BuildActionEntries></BuildAction></Scheme>`);
		const run = (...args: string[]) => exec.capture('/usr/bin/xcodebuild', ['-project', project, ...args, '-xcconfig', own, '-derivedDataPath', join(folder, 'derived'), '-clonedSourcePackagesDirPath', join(folder, 'packages')], { cwd: folder, maxBytes: 32 * 1024 * 1024 });
		const shown = await run('-scheme', 'All', '-destination', 'generic/platform=iOS', '-showBuildSettings', '-json');
		const settings = new Map(JSON.parse(shown.stdout).map(({ target, buildSettings: s }: any) => [target, [s.CODE_SIGN_STYLE, s.DEVELOPMENT_TEAM, s.CODE_SIGN_IDENTITY, s.PROVISIONING_PROFILE_SPECIFIER ?? '', s.MY_FLAG]]));
		const signed = (profile: string) => ['Manual', 'TEAM123456', CERTIFICATE, profile, 'from-user'];
		expect(Object.fromEntries(settings)).toEqual({ GroupsApp: signed(APP), 'Widget-X': signed(WIDGET), GroupsKit: signed(''), GroupsAppTests: signed('') });
		// The variable stands over -xcconfig, and over ours it has to name ours.
		const other = join(folder, 'other.xcconfig');
		writeFileSync(other, 'DEVELOPMENT_TEAM = OTHERTEAM1\n');
		const team = async (variable: string) => {
			const result = await exec.capture('/usr/bin/xcodebuild', ['-project', project, '-scheme', 'All', '-destination', 'generic/platform=iOS', '-xcconfig', own, '-derivedDataPath', join(folder, 'derived'), '-clonedSourcePackagesDirPath', join(folder, 'packages'), 'archive', '-showBuildSettings', '-json'], { cwd: folder, env: { ...process.env, XCODE_XCCONFIG_FILE: variable }, maxBytes: 32 * 1024 * 1024 });
			const [{ buildSettings }] = JSON.parse(result.stdout);
			return [buildSettings.DEVELOPMENT_TEAM, buildSettings.CONFIGURATION];
		};
		expect(await team(other)).toEqual(['OTHERTEAM1', 'Release']);
		expect(await team(own)).toEqual(['TEAM123456', 'Release']);
		const built = await run('-scheme', 'GroupsApp', '-destination', 'generic/platform=iOS Simulator', 'build');
		expect(built.stdout).toContain('BUILD SUCCEEDED');
		expect(built.stdout).toContain("in target 'Helpers' from project 'Helpers'");
		expect(readFileSync(file, 'utf8')).toBe(before);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 600000);
