// The real proof of the file commands: a file added, renamed or removed through the plans is compiled (or not) by xcodebuild.
// Slow (a build each) and needs Xcode and the sweetpad CLI: RSCODE_XCODE_BUILD=1 bun test port/extensions/xcode/test/build-proof.test.ts
import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';

import { CLI, workCopy } from './helpers';

beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

const plans = require('../lib/file-plans');
const exec = require('../lib/exec');
const derived = process.env.RSCODE_XCODE_DERIVED ?? `${require('node:os').tmpdir()}/rscode-xcode-proof-dd`;

async function build(w: any, scheme: string) {
	const result = await exec.capture('/usr/bin/xcodebuild', ['-project', w.xcodeproj, '-scheme', scheme, '-destination', 'generic/platform=iOS Simulator', 'CODE_SIGNING_ALLOWED=NO', '-derivedDataPath', derived, 'build'], { cwd: w.dir });
	return { ok: result.code === 0, tail: result.stdout.split('\n').filter((line: string) => /error:|BUILD (SUCCEEDED|FAILED)/.test(line)).slice(-4).join('\n') };
}

const run = process.env.RSCODE_XCODE_BUILD === '1' && CLI && existsSync('/usr/bin/xcodebuild');

describe.skipIf(!run)('xcodebuild sees what the file commands did', () => {
	test('classic group: a new file is not compiled without membership and is with it', async () => {
		const w = workCopy();
		w.write('App/Models/Extra.swift', 'struct Extra { let n = 1 }\n');
		writeFileSync(`${w.dir}/App/Views/ContentView.swift`, 'import SwiftUI\n\nstruct ContentView: View {\n    var body: some View {\n        Text("\\(Extra().n)")\n    }\n}\n');
		const without = await build(w, 'GroupsApp');
		expect(without.ok).toBe(false);
		expect(without.tail).toContain("cannot find 'Extra'");
		const file = `${w.dir}/App/Models/Extra.swift`;
		await w.apply((ctx: any) => plans.addFiles({ ...ctx, project: w.model() }, [file], ['GroupsApp']));
		const list = await exec.capture('/usr/bin/xcodebuild', ['-list', '-project', w.xcodeproj], {});
		expect(list.code).toBe(0);
		const withMembership = await build(w, 'GroupsApp');
		expect(withMembership.tail).toContain('BUILD SUCCEEDED');
	}, 240000);

	test('a project made without XcodeGen is edited without force: add, rename and remove', async () => {
		const w = workCopy({ plain: true });
		const use = (text: string) => writeFileSync(`${w.dir}/App/Views/ContentView.swift`, `import SwiftUI\n\nstruct ContentView: View {\n    var body: some View {\n        Text("\\(${text})")\n    }\n}\n`);
		const file = w.write('App/Models/Extra.swift', 'struct Extra { let n = 1 }\n');
		use('Extra().n');
		await w.apply((ctx: any) => plans.addFiles({ ...ctx, project: w.model() }, [file], ['GroupsApp']));
		const renamed = `${w.dir}/App/Models/Other.swift`;
		renameSync(file, renamed);
		await w.apply((ctx: any) => plans.renameFile({ ...ctx, project: w.model() }, file, renamed));
		expect((await build(w, 'GroupsApp')).tail).toContain('BUILD SUCCEEDED');
		rmSync(renamed);
		use('1');
		await w.apply((ctx: any) => plans.forgetFile({ ...ctx, project: w.model() }, renamed));
		expect((await build(w, 'GroupsApp')).tail).toContain('BUILD SUCCEEDED');
		expect(w.text()).not.toMatch(/Extra\.swift|Other\.swift/);
	}, 240000);

	test('classic group: rename keeps it compiled; a rename of the file alone breaks the build', async () => {
		const w = workCopy();
		const from = `${w.dir}/App/Models/Item.swift`;
		const to = `${w.dir}/App/Models/Thing.swift`;
		renameSync(from, to);
		const broken = await build(w, 'GroupsApp');
		expect(broken.ok).toBe(false);
		await w.apply((ctx: any) => plans.renameFile({ ...ctx, project: w.model() }, from, to));
		const fixed = await build(w, 'GroupsApp');
		expect(fixed.tail).toContain('BUILD SUCCEEDED');
	}, 240000);

	test('classic group: remove the reference and the file, the build passes; the file alone breaks it', async () => {
		const w = workCopy();
		const file = `${w.dir}/App/Models/Item.swift`;
		rmSync(file);
		const broken = await build(w, 'GroupsApp');
		expect(broken.ok).toBe(false);
		await w.apply((ctx: any) => plans.forgetFile({ ...ctx, project: w.model() }, file));
		const fixed = await build(w, 'GroupsApp');
		expect(fixed.tail).toContain('BUILD SUCCEEDED');
	}, 240000);

	test('synchronized folder: compiled with no project edit; excluded it is not, included again it is', async () => {
		const w = workCopy();
		w.write('Kit/Extra.swift', 'struct Extra { let n = 1 }\n');
		writeFileSync(`${w.dir}/Kit/Kit.swift`, 'public struct Kit {\n    public init() {}\n    public var n: Int { Extra().n }\n}\n');
		const before = w.text();
		const synced = await build(w, 'GroupsKit');
		expect(synced.tail).toContain('BUILD SUCCEEDED');
		expect(w.text()).toBe(before);
		const file = `${w.dir}/Kit/Extra.swift`;
		await w.apply((ctx: any) => plans.setMembership({ ...ctx, project: w.model() }, file, []));
		expect((await build(w, 'GroupsKit')).ok).toBe(false);
		await w.apply((ctx: any) => plans.setMembership({ ...ctx, project: w.model() }, file, ['GroupsKit']));
		expect((await build(w, 'GroupsKit')).tail).toContain('BUILD SUCCEEDED');
	}, 240000);

	test('target settings: what the page wrote is what xcodebuild reads, and the project builds', async () => {
		const w = workCopy();
		const { createSession } = require('../lib/settings-session');
		const posted: any[] = [];
		const session = createSession({
			targetName: 'GroupsApp',
			deps: {
				project: async () => w.model(), xcconfigs: async () => ({}), readText: async (file: string) => (existsSync(file) ? require('node:fs').readFileSync(file, 'utf8') : undefined),
				edit: async (work: any) => ({ value: await w.apply((ctx: any) => work({ ...ctx, project: w.model() })) }), resolve: async () => ({}), identities: async () => [],
				ensureDir: async (dir: string) => require('node:fs').mkdirSync(dir, { recursive: true }), checkPath: async (file: string) => file.startsWith(w.dir), post: (m: any) => posted.push(m), warn: (m: string) => posted.push({ warn: m }),
			},
		});
		for (const message of [
			{ type: 'setField', id: 'bundleId', value: 'dev.rscode.groups.settings' },
			{ type: 'setField', id: 'version', value: '3.4' },
			{ type: 'setField', id: 'build', value: '99' },
			{ type: 'setField', id: 'deployment', value: '18.0' },
			{ type: 'setCapability', id: 'appGroups', enabled: true, values: ['group.dev.rscode.groups'] },
		]) {
			await session.onMessage(message);
		}
		expect(posted.filter((m: any) => m.warn)).toEqual([]);
		const shown = await exec.capture('/usr/bin/xcodebuild', ['-showBuildSettings', '-project', w.xcodeproj, '-target', 'GroupsApp', '-configuration', 'Debug', '-sdk', 'iphonesimulator'], {});
		const value = (key: string) => new RegExp(`^\\s+${key} = (.*)$`, 'm').exec(shown.stdout)?.[1];
		expect([value('PRODUCT_BUNDLE_IDENTIFIER'), value('MARKETING_VERSION'), value('CURRENT_PROJECT_VERSION'), value('IPHONEOS_DEPLOYMENT_TARGET')]).toEqual(['dev.rscode.groups.settings', '3.4', '99', '18.0']);
		expect((await build(w, 'GroupsApp')).tail).toContain('BUILD SUCCEEDED');
	}, 240000);
});
