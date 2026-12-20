import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { CLI, workCopy } from './helpers';

// bun test (1.4.5) sometimes never reports the exit of the first child it spawns (see exec.test.ts).
beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

const plans = require('../lib/file-plans');
const { load } = require('../lib/pbxproj');

const names = (targets: any[]) => targets.map(t => t.name).sort();

test('classify: the phase and type by extension', () => {
	expect(plans.classify('/w/A.swift')).toEqual({ type: 'sourcecode.swift', phase: 'sources' });
	expect(plans.classify('/w/A.m').phase).toBe('sources');
	expect(plans.classify('/w/A.h')).toEqual({ type: 'sourcecode.c.h', phase: 'headers' });
	expect(plans.classify('/w/A.xcassets')).toEqual({ type: 'folder.assetcatalog', phase: 'resources' });
	expect(plans.classify('/w/Info.plist').phase).toBeNull();
	expect(plans.classify('/w/A.unknownext').phase).toBe('resources');
});

describe.skipIf(!CLI)('with the real sweetpad CLI on a copy of the fixture', () => {
	test('a new file in a classic group is referenced in that group and built by the chosen target', async () => {
		const w = workCopy();
		const file = w.write('App/Models/Extra.swift', 'struct Extra {}\n');
		expect(w.model().locate(file)).toBeUndefined();
		await w.apply((ctx: any) => plans.addFiles({ ...ctx, project: w.model() }, [file], ['GroupsApp']));
		const found = w.model().locate(file);
		expect(found.kind).toBe('classic');
		expect(found.group.path).toBe(`${w.dir}/App/Models`);
		expect(names(found.targets)).toEqual(['GroupsApp']);
		expect(found.targets[0].phase).toBe('sources');
	});

	test('a file in a folder with no group yet creates the groups', async () => {
		const w = workCopy();
		const file = w.write('App/Models/Deep/Er/Thing.swift');
		await w.apply((ctx: any) => plans.addFiles({ ...ctx, project: w.model() }, [file], ['GroupsApp']));
		const found = w.model().locate(file);
		expect(found.group.path).toBe(`${w.dir}/App/Models/Deep/Er`);
		expect(names(found.targets)).toEqual(['GroupsApp']);
	});

	test('two targets, two files in one new folder, a name that starts with a dash', async () => {
		const w = workCopy();
		const a = w.write('App/Views/New/-a.swift');
		const b = w.write('App/Views/New/B.swift');
		await w.apply((ctx: any) => plans.addFiles({ ...ctx, project: w.model() }, [a, b], ['GroupsApp', 'GroupsAppTests']));
		for (const file of [a, b]) {
			expect(names(w.model().locate(file).targets)).toEqual(['GroupsApp', 'GroupsAppTests']);
		}
		expect(w.model().groupFor(`${w.dir}/App/Views/New`).rest).toEqual([]);
	});

	test('a file inside a synchronized folder needs nothing, and an excluded one is included again', async () => {
		const w = workCopy();
		const file = w.write('Kit/Added.swift');
		const result = await w.apply((ctx: any) => plans.addFiles({ ...ctx, project: w.model() }, [file], ['GroupsKit']));
		expect(result.value.notes.join()).toContain('synchronized');
		expect(w.model().locate(file).kind).toBe('synced');
		await w.apply((ctx: any) => plans.setMembership({ ...ctx, project: w.model() }, file, []));
		expect(w.model().locate(file).targets.map((t: any) => t.member)).toEqual([false]);
		await w.apply((ctx: any) => plans.addFiles({ ...ctx, project: w.model() }, [file], ['GroupsKit']));
		expect(w.model().locate(file).targets.map((t: any) => t.member)).toEqual([true]);
	});

	test('target membership: move a file between targets; none removes the reference', async () => {
		const w = workCopy();
		const file = `${w.dir}/App/Models/Item.swift`;
		await w.apply((ctx: any) => plans.setMembership({ ...ctx, project: w.model() }, file, ['GroupsApp', 'GroupsAppTests']));
		expect(names(w.model().locate(file).targets)).toEqual(['GroupsApp', 'GroupsAppTests']);
		await w.apply((ctx: any) => plans.setMembership({ ...ctx, project: w.model() }, file, ['GroupsAppTests']));
		expect(names(w.model().locate(file).targets)).toEqual(['GroupsAppTests']);
		const result = await w.apply((ctx: any) => plans.setMembership({ ...ctx, project: w.model() }, file, []));
		expect(result.value.referenceRemoved).toBe(true);
		expect(w.model().locate(file)).toBeUndefined();
	});

	test('remove reference: a file, a group with its files, and a synchronized folder', async () => {
		const w = workCopy();
		const item = `${w.dir}/App/Models/Item.swift`;
		await w.apply((ctx: any) => plans.removeReference({ ...ctx, project: w.model() }, item));
		expect(w.model().locate(item)).toBeUndefined();
		const views = `${w.dir}/App/Views`;
		await w.apply((ctx: any) => plans.removeReference({ ...ctx, project: w.model() }, views));
		expect(w.model().locate(`${views}/ContentView.swift`)).toBeUndefined();
		const kit = `${w.dir}/Kit`;
		await w.apply((ctx: any) => plans.removeReference({ ...ctx, project: w.model() }, kit));
		expect(w.model().synced).toEqual([]);
	});

	test('rename keeps the membership; the file and the project agree', async () => {
		const w = workCopy();
		const from = `${w.dir}/App/Models/Item.swift`;
		await w.apply((ctx: any) => plans.renameFile({ ...ctx, project: w.model() }, from, `${w.dir}/App/Models/Thing.swift`));
		const found = w.model().locate(`${w.dir}/App/Models/Thing.swift`);
		expect(names(found.targets)).toEqual(['GroupsApp']);
		expect(w.model().locate(from)).toBeUndefined();
	});

	test('move to another group keeps the membership and the phase', async () => {
		const w = workCopy();
		const from = `${w.dir}/App/Models/Item.swift`;
		const to = w.write('App/Views/Item.swift');
		await w.apply((ctx: any) => plans.moveFile({ ...ctx, project: w.model() }, from, to));
		expect(w.model().locate(from)).toBeUndefined();
		const found = w.model().locate(to);
		expect(names(found.targets)).toEqual(['GroupsApp']);
		expect(found.group.path).toBe(`${w.dir}/App/Views`);
	});

	test('a deleted file leaves no reference; a deleted synchronized exception is dropped', async () => {
		const w = workCopy();
		const item = `${w.dir}/App/Models/Item.swift`;
		await w.apply((ctx: any) => plans.forgetFile({ ...ctx, project: w.model() }, item));
		expect(w.model().locate(item)).toBeUndefined();
		const file = w.write('Kit/Gone.swift');
		await w.apply((ctx: any) => plans.setMembership({ ...ctx, project: w.model() }, file, []));
		await w.apply((ctx: any) => plans.forgetFile({ ...ctx, project: w.model() }, file));
		expect(w.text()).not.toContain('Gone.swift');
		expect(existsSync(file)).toBe(true);
	});

	test('every edit leaves a minimal diff: only lines about the file change', async () => {
		const w = workCopy();
		const before = w.text().split('\n');
		const file = w.write('App/Models/Extra.swift');
		await w.apply((ctx: any) => plans.addFiles({ ...ctx, project: w.model() }, [file], ['GroupsApp']));
		const after = w.text().split('\n');
		const removed = before.filter(line => !after.includes(line));
		const added = after.filter(line => !before.includes(line));
		expect(removed).toEqual([]);
		expect(added.length).toBe(4);
		expect(added.every(line => line.includes('Extra.swift') || line.includes(' in Sources'))).toBe(true);
		void load;
	});
});
