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

test('Mac Catalyst is specific to native iOS apps across all configurations', () => {
	const hasControl = (model: any, target: any) => fields.readFields(model, target, {}).some((f: any) => f.id === 'macCatalyst');
	expect(hasControl(project, app)).toBe(true);
	for (const target of project.targets.filter((t: any) => t !== app)) expect(hasControl(project, target)).toBe(false);
	expect(hasControl(project, { ...app, isa: 'PBXAggregateTarget' })).toBe(false);
	for (const sdk of ['macosx', 'watchos', 'appletvos', 'xros', '$(UNKNOWN_SDK)']) {
		const model = load(text, '/w/GroupsApp.xcodeproj');
		model.configurations(app.id)[1].settings.SDKROOT = sdk;
		expect(hasControl(model, app)).toBe(false);
	}
	expect(hasControl(load(text.replaceAll('SDKROOT = iphoneos;', '').replaceAll('IPHONEOS_DEPLOYMENT_TARGET = 17.0;', ''), '/w/GroupsApp.xcodeproj'), app)).toBe(false);
});

test('Mac Catalyst separates inherited settings, mixed overrides and Mac interface families', () => {
	const model = load(text, '/w/GroupsApp.xcodeproj');
	const [debug, release] = model.configurations(app.id).map((c: any) => c.settings);
	const key = 'TARGETED_DEVICE_FAMILY[sdk=macosx*]';
	const read = () => Object.fromEntries(fields.readFields(model, app, {}).map((f: any) => [f.id, f]));
	expect(read().macCatalyst).toMatchObject({ value: '', inherited: true });
	expect(read().macCatalystInterface).toBeUndefined();
	for (const config of model.configurations()) config.settings.SUPPORTS_MACCATALYST = 'YES';
	debug.SUPPORTS_MACCATALYST = '$(inherited)';
	expect(read().macCatalyst).toMatchObject({ value: 'YES', inherited: true, sources: { Debug: 'project', Release: 'project' } });
	expect(read().macCatalystInterface).toMatchObject({ value: '2', inherited: true, sourceKey: 'TARGETED_DEVICE_FAMILY' });
	debug[key] = '6';
	expect(read().macCatalystInterface).toMatchObject({ mixed: true, perConfiguration: { Debug: '6', Release: '2' } });
	release.TARGETED_DEVICE_FAMILY = '1,2,6';
	expect(read().macCatalystInterface).toMatchObject({ value: '6', mixed: true });
	expect(read().devices.readOnly).toMatch(/Build Settings/);
	release.SUPPORTS_MACCATALYST = 'NO';
	expect(read().macCatalyst).toMatchObject({ mixed: true, perConfiguration: { Debug: 'YES', Release: 'NO' } });
	expect(read().macCatalystInterface).toBeUndefined();
});

test('Mac Catalyst respects xcconfig values and reports unsupported variants', () => {
	const model = load(text, '/w/GroupsApp.xcodeproj');
	const configurations = model.configurations.bind(model);
	model.configurations = (id: string) => configurations(id).map((c: any) => id === app.id ? { ...c, xcconfig: 'App.xcconfig' } : c);
	const settings = new Map([['SUPPORTS_MACCATALYST', 'YES'], ['TARGETED_DEVICE_FAMILY[sdk=macosx*]', '6']]);
	const read = () => Object.fromEntries(fields.readFields(model, app, { 'App.xcconfig': settings }).map((f: any) => [f.id, f]));
	expect(read().macCatalyst).toMatchObject({ value: 'YES', inherited: true, sources: { Debug: 'target xcconfig', Release: 'target xcconfig' } });
	for (const config of model.configurations(app.id)) delete config.settings.TARGETED_DEVICE_FAMILY;
	expect(read().macCatalystInterface).toMatchObject({ value: '6', inherited: true });
	settings.set('TARGETED_DEVICE_FAMILY[sdk=iphoneos*]', '1');
	expect(read().macCatalystInterface.readOnly).toBeUndefined();
	settings.set('TARGETED_DEVICE_FAMILY[sdk=macosx*]', '$(CUSTOM_FAMILY)');
	expect(read().macCatalystInterface.readOnly).toMatch(/Build Settings/);
	settings.set('SUPPORTS_MACCATALYST[config=Debug]', 'NO');
	expect(read().macCatalyst.readOnly).toMatch(/Build Settings/);
	expect(read().macCatalyst.sourceKey).toBe('SUPPORTS_MACCATALYST[config=Debug]');
	expect(read().macCatalystInterface).toBeUndefined();
});

test('conditional Catalyst values follow the configuration in a shared xcconfig', () => {
	const model = load(text, '/w/GroupsApp.xcodeproj');
	const configurations = model.configurations.bind(model);
	model.configurations = (id: string) => configurations(id).map((c: any) => id === app.id ? { ...c, xcconfig: 'Base.xcconfig' } : c);
	const settings = new Map([
		['SUPPORTS_MACCATALYST[config=Debug]', 'YES'],
		['SUPPORTS_MACCATALYST[config=Release]', 'NO'],
	]);
	const read = () => Object.fromEntries(fields.readFields(model, app, { 'Base.xcconfig': settings }).map((f: any) => [f.id, f]));
	expect(read().macCatalyst).toMatchObject({ mixed: true, perConfiguration: { Debug: 'YES', Release: 'NO' } });
	expect(read().macCatalyst.readOnly).toMatch(/Build Settings/);
	expect(read().macCatalystInterface).toBeUndefined();
	settings.clear();
	settings.set('SUPPORTS_MACCATALYST', 'YES');
	settings.set('TARGETED_DEVICE_FAMILY[config=Release][sdk=macosx*]', '6');
	settings.set('TARGETED_DEVICE_FAMILY[config=Debug][sdk=macosx*]', '2');
	expect(read().macCatalystInterface).toMatchObject({ mixed: true, perConfiguration: { Debug: '2', Release: '6' } });
	expect(read().macCatalystInterface.readOnly).toMatch(/Build Settings/);
	settings.set('TARGETED_DEVICE_FAMILY[arch=arm64]', '6');
	expect(read().macCatalystInterface).toMatchObject({ value: '', perConfiguration: { Debug: '', Release: '' } });
	expect(read().macCatalystInterface.readOnly).toMatch(/Build Settings/);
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
