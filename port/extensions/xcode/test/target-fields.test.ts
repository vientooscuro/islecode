import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const fields = require('../lib/target-fields');
const { load } = require('../lib/pbxproj');
const text = readFileSync(`${import.meta.dir}/fixtures/pbx/groups.pbxproj`, 'utf8');
const project = load(text, '/w/GroupsApp.xcodeproj');
const app = project.targets.find((t: any) => t.name === 'GroupsApp');

test('the common fields of a target read from its configurations', () => {
	const read = fields.readFields(project, app, {});
	const byId = Object.fromEntries(read.map((f: any) => [f.id, f]));
	expect(byId.bundleId.value).toBe('dev.rscode.groups.app');
	expect(byId.bundleId.key).toBe('PRODUCT_BUNDLE_IDENTIFIER');
	expect(byId.deployment.key).toBe('IPHONEOS_DEPLOYMENT_TARGET');
	expect(byId.deployment.value).toBe('17.0');
	expect(byId.signingStyle.value).toBe('Automatic');
	expect(byId.signingStyle.options.map((o: any) => o.value)).toEqual(['Automatic', 'Manual']);
	expect(byId.devices.options.map((o: any) => o.label)).toEqual(['iPhone', 'iPad', 'iPhone and iPad']);
});

test('a value that differs per configuration is mixed and lists each', () => {
	const mixed = load(text.replace('PRODUCT_BUNDLE_IDENTIFIER = dev.rscode.groups.app;', 'PRODUCT_BUNDLE_IDENTIFIER = dev.rscode.groups.debug;'), '/w/GroupsApp.xcodeproj');
	const target = mixed.targets.find((t: any) => t.name === 'GroupsApp');
	const field = fields.readFields(mixed, target, {}).find((f: any) => f.id === 'bundleId');
	expect(field.mixed).toBe(true);
	expect(field.perConfiguration).toEqual({ Debug: 'dev.rscode.groups.app', Release: 'dev.rscode.groups.debug' });
});

test('the deployment key follows the SDK', () => {
	expect(fields.deploymentKey(new Map([['SDKROOT', { value: 'macosx' }]]))).toBe('MACOSX_DEPLOYMENT_TARGET');
	expect(fields.deploymentKey(new Map([['SDKROOT', { value: 'xros' }]]))).toBe('XROS_DEPLOYMENT_TARGET');
	expect(fields.deploymentKey(new Map())).toBe('IPHONEOS_DEPLOYMENT_TARGET');
});

test('validation: what each field accepts', () => {
	expect(fields.validateField('bundleId', 'dev.rscode.app-1')).toBeUndefined();
	expect(fields.validateField('bundleId', 'bad id')).toMatch(/letters/);
	expect(fields.validateField('bundleId', '')).toMatch(/required/);
	expect(fields.validateField('version', '1.2.3')).toBeUndefined();
	expect(fields.validateField('version', '1.x')).toMatch(/numbers/);
	expect(fields.validateField('build', '42')).toBeUndefined();
	expect(fields.validateField('deployment', '17.0')).toBeUndefined();
	expect(fields.validateField('team', 'ABCDE12345')).toBeUndefined();
	expect(fields.validateField('team', '')).toBeUndefined();
	expect(fields.validateField('team', 'abc')).toMatch(/10/);
	expect(fields.validateField('devices', '1,2')).toBeUndefined();
	expect(fields.validateField('devices', '3')).toMatch(/one of/);
	expect(fields.validateField('signingStyle', 'Manual')).toBeUndefined();
	expect(fields.validateField('displayName', 'a\nb')).toMatch(/one line/);
	expect(fields.validateField('nope', 'x')).toMatch(/Unknown/);
});

test('build setting keys and values that may be written', () => {
	expect(fields.validKey('SWIFT_VERSION')).toBe(true);
	expect(fields.validKey('OTHER_LDFLAGS[sdk=iphoneos*]')).toBe(true);
	expect(fields.validKey('-evil')).toBe(false);
	expect(fields.validKey('A=B')).toBe(false);
	expect(fields.validKey('')).toBe(false);
	expect(fields.validValue('-ObjC $(inherited)')).toBe(true);
	expect(fields.validValue('a\0b')).toBe(false);
	expect(fields.validValue('a\nb')).toBe(false);
});

test('team ids already written in the project, nothing more', () => {
	const withTeam = load(text.replace('SWIFT_VERSION = 5.0;', 'SWIFT_VERSION = 5.0;\n\t\t\t\tDEVELOPMENT_TEAM = ABCDE12345;'), '/w/GroupsApp.xcodeproj');
	expect(fields.teamIds(withTeam)).toEqual(['ABCDE12345']);
	expect(fields.teamIds(project)).toEqual([]);
});
