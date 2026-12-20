import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const { load } = require('../lib/pbxproj');
const view = require('../lib/signing-view');

const path = resolve(import.meta.dir, '../../../fixtures/swift/ios-app/JourneyApp.xcodeproj');
const project = load(readFileSync(`${path}/project.pbxproj`, 'utf8'), path);
const target = project.targets.find((entry: any) => entry.name === 'JourneyApp');

test('the project says team, style and bundle id for each configuration', () => {
	const configs = view.configurationsOf(project, target, {});
	expect(configs.map((item: any) => item.name)).toEqual(['Debug', 'Release']);
	expect(configs[0]).toMatchObject({ style: 'Automatic', bundleId: 'dev.rscode.journey.app', team: '', platform: 'iOS' });
});

const profile = (extra: any = {}) => ({ name: 'iOS Team Provisioning Profile: dev.rscode.journey.app', uuid: 'U', team: 'TEAM123456', teamName: 'T', appId: 'TEAM123456.dev.rscode.journey.app', platforms: ['iOS'], created: 1, expires: Date.now() + 90 * 86400000, devices: 2, allDevices: false, certificates: 1, managed: true, kind: 'development', entitlements: { 'aps-environment': 'development' }, ...extra });

test('a profile that lacks a capability is reported with the next step', () => {
	const config = { ...view.configurationsOf(project, target, {})[0], team: 'TEAM123456' };
	const state = view.assess(config, { 'aps-environment': 'development', 'com.apple.security.application-groups': ['group.dev.rscode'] }, [profile()]);
	expect(state.profile.name).toContain('Team Provisioning Profile');
	expect(state.diff.find((row: any) => row.key === 'com.apple.security.application-groups').status).toBe('missing');
	expect(state.problems.join(' ')).toContain('lacks: com.apple.security.application-groups');
	expect(state.next).toContain('Create or Update Provisioning Profile');
	expect(state.outside[0].what).toContain('App group identifiers');
});

test('no installed profile and an expiring one are problems; a good one is not', () => {
	const config = { ...view.configurationsOf(project, target, {})[0], team: 'TEAM123456' };
	expect(view.assess(config, {}, []).problems[0]).toContain('No installed profile covers dev.rscode.journey.app');
	expect(view.assess(config, {}, [profile({ expires: Date.now() + 3 * 86400000 })]).problems[0]).toContain('Expires in');
	expect(view.assess(config, {}, [profile()]).problems).toEqual([]);
});

test('manual profiles must be specified and belong to the configured bundle', () => {
	const config = { ...view.configurationsOf(project, target, {})[0], team: 'TEAM123456', style: 'Manual', specifier: 'U' };
	expect(view.assess(config, {}, [profile({ appId: 'TEAM123456.dev.other' })]).profile).toBeUndefined();
	expect(view.assess({ ...config, specifier: '' }, {}, [profile()]).profile).toBeUndefined();
});

test('a disabled entitlement in a profile does not grant it to the target', () => {
	const config = { ...view.configurationsOf(project, target, {})[0], team: 'TEAM123456' };
	const key = 'com.apple.developer.healthkit';
	const assessed = view.assess(config, { [key]: true }, [profile({ entitlements: { [key]: false } })]);
	expect(assessed.diff).toContainEqual({ key, status: 'different', wanted: true, granted: false });
});
