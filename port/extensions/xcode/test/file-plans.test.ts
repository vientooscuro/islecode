import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';

import { CLI, workCopy } from './helpers';

// bun test (1.4.5) sometimes never reports the exit of the first child it spawns (see exec.test.ts).
beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

const plans = require('../lib/file-plans');
const { load } = require('../lib/pbxproj');

const names = (targets: any[]) => targets.map(t => t.name).sort();
const fixture = readFileSync(`${import.meta.dir}/fixtures/pbx/groups.pbxproj`, 'utf8');

test('group moves refuse cycles, repeated references, naming conflicts and synchronized destinations before invoking the CLI', async () => {
	const base = load(fixture, '/w/GroupsApp.xcodeproj');
	const app = base.locate('/w/App').group.id;
	const models = base.locate('/w/App/Models').group.id;
	const tests = base.locate('/w/Tests').group.id;
	const calls: unknown[] = [];
	const cli = (...args: any[]) => { calls.push(args); };
	for (const [id, target] of [[app, app], [app, models], [base.mainGroup, tests], [models, app], [models, base.synced[0].id], [app, base.root.productRefGroup]]) {
		await expect(plans.moveToGroup({ project: base, cli }, id, target)).rejects.toThrow();
	}
	const collision = load(fixture.replace('path = ItemTests.swift;', 'name = mOdELs; path = ItemTests.swift;'), base.path);
	await expect(plans.moveToGroup({ project: collision, cli }, models, tests)).rejects.toThrow();
	const repeated = load(fixture.replace(`${models} /* Models */,`, `${models}, ${models} /* Models */,`), base.path);
	await expect(plans.moveToGroup({ project: repeated, cli }, models, tests)).rejects.toThrow();
	expect(calls).toEqual([]);
});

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
		const before = w.model().locate(from);
		await w.apply((ctx: any) => plans.moveFile({ ...ctx, project: w.model() }, from, to));
		expect(w.model().locate(from)).toBeUndefined();
		const found = w.model().locate(to);
		expect(found.ref.id).toBe(before.ref.id);
		expect(names(found.targets)).toEqual(['GroupsApp']);
		expect(found.group.path).toBe(`${w.dir}/App/Views`);
	});

	test('a partial group move rolls back when a reference resolves to the wrong file', async () => {
		const w = workCopy();
		const project = w.model();
		const id = project.locate(`${w.dir}/App/Models`).group.id;
		const target = project.locate(`${w.dir}/Tests`).group.id;
		await expect(w.apply((ctx: any) => plans.moveToGroup({
			...ctx,
			project,
			cli: async (...args: any[]) => {
				await ctx.cli(...args);
				await ctx.editText((text: string) => text.replace('path = Item.swift;', 'path = Lost.swift;'));
			},
		}, id, target))).rejects.toThrow(/reference to Item.swift/);
		expect(w.text()).toBe(project.text);
		expect(w.editor.last).toBeUndefined();
	});

	test('a physical group move rebases SOURCE_ROOT and outside references and creates missing parents', async () => {
		const w = workCopy();
		w.write('GroupsApp.xcodeproj/project.pbxproj', w.text()
			.replace('path = Item.swift; sourceTree = "<group>";', 'path = App/Models/Item.swift; sourceTree = SOURCE_ROOT;')
			.replace('path = ContentView.swift;', 'path = ../../Shared.swift;'));
		const project = w.model();
		await w.apply((ctx: any) => plans.moveFile({ ...ctx, project }, `${w.dir}/App`, `${w.dir}/Tests/More/App`));
		const after = w.model();
		const app = after.locate(`${w.dir}/Tests/More/App`).group;
		expect(after.parents.get(app.id)).toBe(after.locate(`${w.dir}/Tests/More`).group.id);
		expect(after.locate(`${w.dir}/Tests/More/App/Models/Item.swift`).ref.id).toBe(project.locate(`${w.dir}/App/Models/Item.swift`).ref.id);
		expect(after.locate(`${w.dir}/Shared.swift`).ref.id).toBe(project.locate(`${w.dir}/Shared.swift`).ref.id);
	});

	test('physical moves keep local package dependencies and project-relative support file settings in sync', async () => {
		const w = workCopy();
		w.write('GroupsApp.xcodeproj/project.pbxproj', w.text().replace('GENERATE_INFOPLIST_FILE = YES;', [
			'INFOPLIST_FILE = Packages/Helpers/Info.plist;',
			'CODE_SIGN_ENTITLEMENTS = "$(SRCROOT)/Packages/Helpers/$(TARGET_NAME).entitlements";',
			'SWIFT_OBJC_BRIDGING_HEADER = PackagesExtra/Bridge.h;',
		].join('\n\t\t\t\t')));
		const project = w.model();
		const reference = project.locate(`${w.dir}/Packages/Helpers`).ref.id;
		await w.apply((ctx: any) => plans.moveFile({ ...ctx, project }, `${w.dir}/Packages`, `${w.dir}/Tests/Packages`));
		const result = w.model();
		expect(result.locate(`${w.dir}/Tests/Packages/Helpers`).ref.id).toBe(reference);
		expect(result.packages.find((pkg: any) => pkg.kind === 'local').location).toBe('Tests/Packages/Helpers');
		expect(result.text).toContain('INFOPLIST_FILE = Tests/Packages/Helpers/Info.plist;');
		expect(result.text).toContain('CODE_SIGN_ENTITLEMENTS = "$(SRCROOT)/Tests/Packages/Helpers/$(TARGET_NAME).entitlements";');
		expect(result.text).toContain('SWIFT_OBJC_BRIDGING_HEADER = PackagesExtra/Bridge.h;');
	});

	test('physical moves reject collisions with existing nested references and keep unrelated references intact', async () => {
		const w = workCopy();
		w.write('GroupsApp.xcodeproj/project.pbxproj', w.text().replace('path = ItemTests.swift;', 'path = Models/Item.swift;'));
		const project = w.model();
		await expect(w.apply((ctx: any) => plans.moveFile({ ...ctx, project }, `${w.dir}/App/Models`, `${w.dir}/Tests/Models`))).rejects.toThrow();
		expect(w.text()).toBe(project.text);
	});

	test('moving across a synchronized boundary cannot discard membership, same-root moves keep exclusions', async () => {
		const w = workCopy();
		const from = w.write('Kit/Hold.swift');
		const to = w.write('Kit/Folder/Hold.swift');
		await w.apply((ctx: any) => plans.setMembership({ ...ctx, project: w.model() }, from, []));
		const before = w.model();
		const other = `${w.dir}/App/Models/Item.swift`;
		for (const [a, b] of [[from, other], [other, to], [`${w.dir}/App`, `${w.dir}/Kit/App`]]) {
			await expect(w.apply((ctx: any) => plans.moveFile({ ...ctx, project: before }, a, b))).rejects.toThrow(/synchronized/i);
			expect(w.text()).toBe(before.text);
		}
		await w.apply((ctx: any) => plans.moveFile({ ...ctx, project: before }, from, to));
		expect(w.model().locate(to).targets).toEqual(before.locate(from).targets);
		expect(w.model().locate(from).targets[0].member).toBe(true);
		const after = w.model();
		await expect(w.apply((ctx: any) => plans.moveFile({ ...ctx, project: after }, from, to))).rejects.toThrow(/exception/i);
		expect(w.text()).toBe(after.text);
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
