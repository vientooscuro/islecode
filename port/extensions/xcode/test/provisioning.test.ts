import { beforeAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

const provisioning = require('../lib/provisioning');
const exec = require('../lib/exec');

test('without a key: the Xcode account, provisioning updates, a generic device destination, no device registration', () => {
	const { args, source } = provisioning.updateArgs({ project: '/w/A.xcodeproj', scheme: 'A', configuration: 'Debug' });
	expect(source).toBe('Xcode account');
	expect(args).toEqual(['-project', '/w/A.xcodeproj', '-scheme', 'A', '-configuration', 'Debug', '-destination', 'generic/platform=iOS', '-allowProvisioningUpdates', 'build']);
	expect(args).not.toContain('-allowProvisioningDeviceRegistration');
});

test('device registration is its own choice, and an API key goes as the three flags', () => {
	const { args, source } = provisioning.updateArgs({ project: '/w/A.xcodeproj', scheme: 'A', register: true, deviceId: 'AA01-BB02', key: { path: '/keys/AuthKey_X.p8', id: 'KEYID', issuer: 'ISSUER' } });
	expect(source).toBe('App Store Connect API key');
	expect(args).toEqual(['-project', '/w/A.xcodeproj', '-scheme', 'A', '-destination', 'id=AA01-BB02', '-allowProvisioningUpdates', '-authenticationKeyPath', '/keys/AuthKey_X.p8', '-authenticationKeyID', 'KEYID', '-authenticationKeyIssuerID', 'ISSUER', '-allowProvisioningDeviceRegistration', 'build']);
	for (const deviceId of [undefined, '', 'AA01,other']) {
		expect(provisioning.updateArgs({ project: '/w/A.xcodeproj', scheme: 'A', register: true, deviceId }).error).toContain('device');
	}
});

test('a half-set key and the setting turned off stop before anything runs', () => {
	expect(provisioning.updateArgs({ project: '/p', scheme: 's', key: { path: '/k.p8' } }).error).toContain('needs its path, key ID and issuer ID');
	expect(provisioning.updateArgs({ project: '/p', scheme: 's', provisioning: false }).error).toContain('sweetpad.build.allowProvisioningUpdates');
});

test('a stub xcodebuild records the arguments it was started with, as an array and without a shell', async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'xc-stub-')));
	try {
		const record = `${dir}/args.txt`;
		writeFileSync(`${dir}/xcodebuild`, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${record}'; done\necho '** BUILD SUCCEEDED **'\n`);
		chmodSync(`${dir}/xcodebuild`, 0o755);
		const { args } = provisioning.updateArgs({ project: `${dir}/My App.xcodeproj`, scheme: 'My App; touch pwned', register: true, deviceId: 'AA01-BB02' });
		const result = await exec.capture(`${dir}/xcodebuild`, args, { cwd: dir });
		expect(result.stdout).toContain('BUILD SUCCEEDED');
		expect(readFileSync(record, 'utf8').split('\n').filter(Boolean)).toEqual(args);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the modal names what can change in the account, and what cannot be created', () => {
	const outside = provisioning.outsideXcodebuild({ 'aps-environment': 'development', 'com.apple.security.application-groups': ['group.com.example.app'], 'com.apple.developer.icloud-container-identifiers': ['iCloud.com.example.app'], 'com.apple.developer.family-controls': true });
	expect(outside.map((item: any) => item.what.split(' (')[0])).toEqual(['App group identifiers', 'iCloud containers', 'Push notifications: the key or certificate that sends them', 'Family Controls']);
	expect(outside.every((item: any) => item.link.startsWith('https://developer.apple.com/'))).toBe(true);
	const text = provisioning.confirmation({ target: 'App', bundleId: 'com.example.app', team: 'TEAM123456', capabilities: ['Push Notifications'], register: false, source: 'Xcode account', outside });
	for (const part of ['app id', 'capabilities', 'certificate', 'provisioning profile', 'will not register any device', 'cannot create']) {
		expect(text).toContain(part);
	}
	expect(provisioning.confirmation({ target: 'App', bundleId: 'x', capabilities: [], register: true, source: 'Xcode account', outside: [] })).toContain('register the destination device');
});

// Recorded from xcodebuild 27.3 on the iOS fixture for generic/platform=iOS, without -allowProvisioningUpdates (nothing in any account changes).
const REAL: Array<[string, string, RegExp]> = [
	['/w/App.xcodeproj: error: Signing for "App" requires a development team. Select a development team in the Signing & Capabilities editor. (in target \'App\' from project \'App\')', 'no development team', /Target Settings/],
	['/w/App.xcodeproj: error: No profiles for \'dev.example.app\' were found: Xcode couldn\'t find any iOS App Development provisioning profiles matching \'dev.example.app\'. Automatic signing is disabled and unable to generate a profile. To enable automatic signing, pass -allowProvisioningUpdates to xcodebuild. (in target \'App\' from project \'App\')', 'No provisioning profile matches', /Create or Update/],
	['/w/App.xcodeproj: error: No profile for team \'ZZZZZZZZZZ\' matching \'Nonexistent\' found: Xcode couldn\'t find any provisioning profiles matching \'ZZZZZZZZZZ/Nonexistent\'. Install the profile (by dragging and dropping it onto Xcode\'s dock item) or select a different one in the Signing & Capabilities tab of the target editor. (in target \'App\' from project \'App\')', 'named provisioning profile is not installed', /automatic signing/],
];

const RECORDED: Array<[string, string, RegExp]> = [
	['error: No Accounts: Add a new account in Accounts settings. (in target \'App\' from project \'App\')', 'No Apple account', /sign in/],
	['error: Your team has no devices from which to generate a provisioning profile. Connect a device to use for development, or manually add device IDs in the developer portal. (in target \'App\')', 'no registered device', /Register/],
	['error: Provisioning profile "iOS Team Provisioning Profile: com.example.app" doesn\'t include the currently selected device "Phone" (identifier 0000). (in target \'App\')', 'does not include this device', /device registration/],
	['error: Provisioning profile "X" doesn\'t include the Push Notifications capability. (in target \'App\')', 'lacks a capability', /request to Apple/],
	['error: No profiles for \'com.example.app\' were found: Xcode couldn\'t find any iOS App Development provisioning profiles matching \'com.example.app\'. Automatic signing is disabled and unable to generate a profile. To enable automatic signing, pass -allowProvisioningUpdates to xcodebuild. (in target \'App\')', 'No provisioning profile matches', /Create or Update/],
	['error: Signing for "App" requires a development team. Select a development team in the Signing & Capabilities editor. (in target \'App\')', 'no development team', /Target Settings/],
	['error: The app identifier "com.example.app" cannot be registered to your development team because it is not available. Change your bundle identifier to a unique string to try again.', 'belongs to another team', /unique/],
	['error: Provisioning profile "X" doesn\'t include signing certificate "Apple Development: A (B)". (in target \'App\')', 'No usable signing certificate', /certificate/],
];

test('signing errors of xcodebuild become a cause and a next step', () => {
	for (const [line, title, next] of [...REAL, ...RECORDED]) {
		const found = provisioning.explain(`Build settings\n${line}\n** BUILD FAILED **`);
		expect(found.title).toContain(title);
		expect(found.next).toMatch(next);
	}
	expect(provisioning.explain('error: something else entirely\n** BUILD FAILED **')).toBeUndefined();
});

test('the account confirmation names the scheme, other targets and possible dependency updates', () => {
	const detail = require('../lib/provisioning').confirmation({ target: 'App', scheme: 'All', additionalTargets: ['Watch', 'Widget'], capabilities: [], outside: [] });
	expect(detail).toContain('Scheme All');
	expect(detail).toContain('dependencies');
	expect(detail).toContain('Watch, Widget');
});

test('a message about an account names the page of RSCode before the one of Xcode', () => {
	for (const line of ['error: No Accounts: Add a new account in Accounts settings.', 'error: Unable to authenticate']) {
		const { next } = provisioning.explain(line);
		expect(next.indexOf(provisioning.ACCOUNTS)).toBeGreaterThan(-1);
		expect(next.indexOf(provisioning.ACCOUNTS)).toBeLessThan(next.indexOf('Xcode > Settings > Accounts'));
	}
});
