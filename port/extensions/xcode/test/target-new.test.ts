import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const { load } = require('../lib/pbxproj');
const { TEMPLATES } = require('../lib/target-templates');
const { addTarget, PlanError } = require('../lib/target-new');
const { deleteTarget } = require('../lib/target-delete');
const { parse } = require('../lib/plist');

const ROOT = resolve(import.meta.dir, '../../../fixtures/swift');
const FIXTURES = [
	{ dir: 'ios-app', xcodeproj: 'JourneyApp.xcodeproj', host: 'JourneyApp' },
	{ dir: 'ios-groups', xcodeproj: 'GroupsApp.xcodeproj', host: 'GroupsApp' },
];

function open(fixture: (typeof FIXTURES)[number]) {
	const path = `${ROOT}/${fixture.dir}/${fixture.xcodeproj}`;
	return { path, text: readFileSync(`${path}/project.pbxproj`, 'utf8') };
}

for (const fixture of FIXTURES) {
	describe(`${fixture.dir}: every template adds and deletes without a trace`, () => {
		for (const template of TEMPLATES) {
			for (const layout of ['classic', 'synced']) {
				test(`${template.id} (${layout} layout)`, () => {
					const { path, text } = open(fixture);
					const project = load(text, path);
					const name = `New${template.id}`;
					const options = { name, host: template.kind === 'tool' || template.kind === 'app' ? undefined : fixture.host, layout };
					if (template.id === 'macApp') {
						expect(() => addTarget(project, template.id, options)).toThrow(PlanError);
						return;
					}
					const added = addTarget(project, template.id, options);
					const next = load(added.text, path);
					const target = next.targets.find((entry: any) => entry.name === name);
					expect(target).toBeTruthy();
					expect(target.productType).toBe(`com.apple.product-type.${template.productType}`);
					expect(added.files.length).toBeGreaterThan(0);
					expect(next.root.targets).toContain(target.id);
					// References resolve: every id used in a list or value exists.
					for (const object of Object.values(next.objects) as any[]) {
						for (const key of ['productReference', 'buildConfigurationList', 'targetProxy', 'fileRef', 'target']) {
							if (typeof object[key] === 'string' && /^[0-9A-F]{24}$/.test(object[key])) {
								expect(next.objects[object[key]]).toBeTruthy();
							}
						}
					}
					const host = next.targets.find((entry: any) => entry.name === fixture.host);
					if (template.embed && template.embed !== 'link') {
						const embedded = host && (next.objects[host.id].buildPhases as string[]).some(id => next.objects[id].isa === 'PBXCopyFilesBuildPhase' && next.objects[id].files.some((file: string) => next.objects[file].fileRef === next.objects[target.id].productReference));
						expect(embedded).toBe(true);
					}
					if (template.kind === 'test') {
						expect(next.objects[target.id].dependencies.length).toBe(1);
					}
					const removed = deleteTarget(next, target.id);
					expect(removed.text).toBe(text);
					expect(() => parse(removed.text)).not.toThrow();
				});
			}
		}
	});
}

test('a taken or unsafe name is refused', () => {
	const { path, text } = open(FIXTURES[0]);
	const project = load(text, path);
	expect(() => addTarget(project, 'framework', { name: 'JourneyApp' })).toThrow(PlanError);
	expect(() => addTarget(project, 'framework', { name: '../Evil' })).toThrow(PlanError);
	expect(() => addTarget(project, 'framework', { name: '-rf' })).toThrow(PlanError);
	expect(() => addTarget(project, 'uiTest', { name: 'UITests' })).toThrow(PlanError);
	for (const template of ['watchApp', 'appClip']) {
		expect(() => addTarget(project, template, { name: 'Companion' })).toThrow(PlanError);
	}
});

test('framework tests link their module without trying to launch it as an application', () => {
	const { path, text } = open(FIXTURES[0]);
	const framework = addTarget(load(text, path), 'framework', { name: 'LibraryKit' });
	const tests = addTarget(load(framework.text, path), 'unitTestSwiftTesting', { name: 'LibraryTests', host: 'LibraryKit' });
	const project = load(tests.text, path);
	for (const { settings } of project.configurations(tests.scheme.targetId)) {
		expect(settings.TEST_HOST).toBeUndefined();
		expect(settings.BUNDLE_LOADER).toBeUndefined();
	}
	const phases = project.objects[tests.scheme.targetId].buildPhases.map((id: string) => project.objects[id]);
	const links = phases.find((p: any) => p.isa === 'PBXFrameworksBuildPhase').files;
	expect(links.map((id: string) => project.objects[id].fileRef)).toContain(project.objects[framework.scheme.targetId].productReference);
});

test('ids of new objects do not collide and are the same on every run', () => {
	const { path, text } = open(FIXTURES[1]);
	const first = addTarget(load(text, path), 'widget', { name: 'W', host: 'GroupsApp' }).text;
	const second = addTarget(load(text, path), 'widget', { name: 'W', host: 'GroupsApp' }).text;
	expect(first).toBe(second);
});

test('a new project is a readable project with one target in the layout Xcode writes', () => {
	const { newProject } = require('../lib/project-new');
	for (const template of ['iosAppSwiftUI', 'iosAppUIKit', 'macApp', 'framework', 'commandLineTool']) {
		const made = newProject({ name: 'Fresh', template, organization: 'com.example', projectFolder: '/w' });
		const project = load(made.text, made.xcodeproj);
		expect(project.targets.map((target: any) => target.name)).toEqual(['Fresh']);
		expect(project.synced.length).toBe(1);
		expect(made.text.startsWith('// !$*UTF8*$!\n{\n\tarchiveVersion = 1;')).toBe(true);
		expect(made.files.map((file: any) => file.path).every((file: string) => file.startsWith('/w/Fresh/'))).toBe(true);
	}
	expect(() => newProject({ name: '../x', template: 'iosAppSwiftUI', projectFolder: '/w' })).toThrow();
	expect(() => newProject({ name: 'X', template: 'widget', projectFolder: '/w' })).toThrow();
});
