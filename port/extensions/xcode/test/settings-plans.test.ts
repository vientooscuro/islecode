import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CLI, workCopy } from './helpers';

beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

const plans = require('../lib/settings-plans');
const fields = require('../lib/target-fields');

const recorder = () => {
	const calls: any[] = [];
	return { calls, cli: async (command: string[], options: any, positionals: string[]) => (calls.push({ command, options, positionals }), {}) };
};

test('settings set and unset: argument shapes, values stay positional data', async () => {
	const { calls, cli } = recorder();
	await plans.setBuildSetting({ cli }, { target: 'GroupsApp', configuration: 'Debug', key: 'OTHER_LDFLAGS', value: '-ObjC $(inherited)' });
	await plans.setBuildSetting({ cli }, { key: 'SWIFT_VERSION', value: '6.0' });
	await plans.unsetBuildSetting({ cli }, { target: 'GroupsApp', key: 'MARKETING_VERSION' });
	expect(calls).toEqual([
		{ command: ['pbxproj', 'settings', 'set'], options: { '--target': 'GroupsApp', '--configuration': 'Debug' }, positionals: ['OTHER_LDFLAGS=-ObjC $(inherited)'] },
		{ command: ['pbxproj', 'settings', 'set'], options: {}, positionals: ['SWIFT_VERSION=6.0'] },
		{ command: ['pbxproj', 'settings', 'unset'], options: { '--target': 'GroupsApp' }, positionals: ['MARKETING_VERSION'] },
	]);
});

test('invalid keys and values never reach the CLI', async () => {
	const { calls, cli } = recorder();
	await expect(plans.setBuildSetting({ cli }, { key: '-x', value: '1' })).rejects.toThrow(/key/);
	await expect(plans.setBuildSetting({ cli }, { key: 'A', value: 'a\nb' })).rejects.toThrow(/value/);
	await expect(plans.setField({ cli }, { name: 'GroupsApp' }, { id: 'bundleId', key: 'PRODUCT_BUNDLE_IDENTIFIER' }, 'bad id')).rejects.toThrow(/letters/);
	expect(calls).toEqual([]);
});

test('a field set to nothing is unset', async () => {
	const { calls, cli } = recorder();
	await plans.setField({ cli }, { name: 'GroupsApp' }, { id: 'team', key: 'DEVELOPMENT_TEAM' }, '');
	expect(calls[0].command).toEqual(['pbxproj', 'settings', 'unset']);
});

test('package requirements: flags, and what is refused', async () => {
	const { calls, cli } = recorder();
	await plans.addPackage({ cli }, { url: 'https://github.com/a/b.git', requirement: { kind: 'from', version: '1.2.3' }, products: ['B'], targets: ['GroupsApp'] });
	await plans.updatePackage({ cli }, { package: 'b', requirement: { kind: 'branch', branch: '-main' } });
	await plans.removePackage({ cli }, { package: 'b', product: 'B', target: 'GroupsApp' });
	expect(calls).toEqual([
		{ command: ['dependency', 'add'], options: { '--from': '1.2.3', '--product': ['B'], '--target': ['GroupsApp'], '--no-resolve': true }, positionals: ['https://github.com/a/b.git'] },
		{ command: ['dependency', 'update'], options: { '--branch': '-main', '--no-resolve': true }, positionals: ['b'] },
		{ command: ['dependency', 'remove'], options: { '--product': 'B', '--target': 'GroupsApp' }, positionals: ['b'] },
	]);
	await expect(plans.addPackage({ cli }, { url: 'x y', requirement: { kind: 'from', version: '1' }, products: ['B'], targets: ['A'] })).rejects.toThrow(/URL/);
	await expect(plans.addPackage({ cli }, { url: 'https://a/b', requirement: { kind: 'from', version: 'v1' }, products: ['B'], targets: ['A'] })).rejects.toThrow(/version/);
	await expect(plans.addPackage({ cli }, { url: 'https://a/b', requirement: { kind: 'from', version: '1.0.0' }, products: [], targets: ['A'] })).rejects.toThrow(/product/);
});

describe.skipIf(!CLI)('with the real sweetpad CLI on a copy of the fixture', () => {
	test('Mac Catalyst writes only to the chosen app, keeps iOS families and restores inheritance', async () => {
		const w = workCopy({ plain: true });
		try {
			const model = w.model();
			const app = model.targets.find((t: any) => t.name === 'GroupsApp');
			const settings = () => w.model().configurations(app.id).map((c: any) => c.settings);
			const original = settings();
			const set = (id: string, value: string) => w.apply((ctx: any) =>
				plans.setField(ctx, app, fields.readFields(w.model(), app, {}).find((f: any) => f.id === id), value));
			const key = 'TARGETED_DEVICE_FAMILY[sdk=macosx*]';
			await set('macCatalyst', 'YES');
			expect(settings()).toEqual(original.map((s: any) => ({ ...s, SUPPORTS_MACCATALYST: 'YES' })));
			await set('macCatalystInterface', '6');
			expect(settings()).toEqual(original.map((s: any) => ({ ...s, SUPPORTS_MACCATALYST: 'YES', [key]: '6' })));
			for (const id of [model.rootId, ...model.targets.map((t: any) => t.id)].filter(id => id !== app.id)) {
				expect(w.model().configurations(id)).toEqual(model.configurations(id));
			}
			await set('macCatalyst', 'NO');
			expect(settings().map((s: any) => s[key])).toEqual(['6', '6']);
			await w.editor.undo();
			await set('macCatalystInterface', '2');
			expect(settings().map((s: any) => s[key])).toEqual(['2', '2']);
			await set('macCatalystInterface', '');
			await set('macCatalyst', '');
			expect(settings()).toEqual(original);
		} finally {
			rmSync(w.dir, { recursive: true, force: true });
		}
	});

	test('set the common fields, read them back, and the project still loads', async () => {
		const w = workCopy();
		const target = () => w.model().targets.find((t: any) => t.name === 'GroupsApp');
		const set = (id: string, value: string) => w.apply((ctx: any) => {
			const project = w.model();
			const field = fields.readFields(project, target(), {}).find((f: any) => f.id === id);
			return plans.setField(ctx, target(), field, value);
		});
		await set('bundleId', 'dev.rscode.groups.changed');
		await set('version', '2.5');
		await set('build', '77');
		await set('deployment', '18.0');
		await set('team', 'ABCDE12345');
		await set('signingStyle', 'Manual');
		await set('devices', '1');
		await set('displayName', 'Groups Demo');
		const read = Object.fromEntries(fields.readFields(w.model(), target(), {}).map((f: any) => [f.id, f.value]));
		expect(read).toMatchObject({ bundleId: 'dev.rscode.groups.changed', version: '2.5', build: '77', deployment: '18.0', team: 'ABCDE12345', signingStyle: 'Manual', devices: '1', displayName: 'Groups Demo' });
		await set('team', '');
		expect(fields.readFields(w.model(), target(), {}).find((f: any) => f.id === 'team').value).toBe('');
	});

	test('one configuration only', async () => {
		const w = workCopy();
		await w.apply((ctx: any) => plans.setBuildSetting(ctx, { target: 'GroupsApp', configuration: 'Debug', key: 'SWIFT_ACTIVE_COMPILATION_CONDITIONS', value: 'DEBUG FEATURE_X' }));
		const configs = w.model().configurations(w.model().targets.find((t: any) => t.name === 'GroupsApp').id);
		expect(Object.fromEntries(configs.map((c: any) => [c.name, c.settings.SWIFT_ACTIVE_COMPILATION_CONDITIONS]))).toEqual({ Debug: 'DEBUG FEATURE_X', Release: undefined });
	});

	test('a local package is added to a target and removed again', async () => {
		const w = workCopy();
		const pkg = mkdtempSync(join(tmpdir(), 'xc-pkg-'));
		mkdirSync(join(pkg, 'Sources/Other'), { recursive: true });
		writeFileSync(join(pkg, 'Package.swift'), '// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: "Other", products: [.library(name: "Other", targets: ["Other"])], targets: [.target(name: "Other")])\n');
		writeFileSync(join(pkg, 'Sources/Other/O.swift'), 'public struct O {}\n');
		await w.apply((ctx: any) => plans.addPackage(ctx, { url: pkg, requirement: undefined, products: ['Other'], targets: ['GroupsApp'] }));
		const added = w.model().packages.find((p: any) => p.kind === 'local' && p.products.some((x: any) => x.name === 'Other'));
		expect(added.products).toEqual([{ name: 'Other', targets: ['GroupsApp'] }]);
		await w.apply((ctx: any) => plans.removePackage(ctx, { package: added.location }));
		expect(w.model().packages.some((p: any) => p.products.some((x: any) => x.name === 'Other'))).toBe(false);
	});
});
