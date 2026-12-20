import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const { load } = require('../lib/pbxproj');
const { duplicateTarget, renameTarget } = require('../lib/target-edit');
const { deleteTarget } = require('../lib/target-delete');
const { addTarget } = require('../lib/target-new');
const { parse } = require('../lib/plist');

const ROOT = resolve(import.meta.dir, '../../../fixtures/swift');
const FIXTURES = [
	{ dir: 'ios-app', xcodeproj: 'JourneyApp.xcodeproj', host: 'JourneyApp', tests: 'JourneyAppTests' },
	{ dir: 'ios-groups', xcodeproj: 'GroupsApp.xcodeproj', host: 'GroupsApp', tests: 'GroupsAppTests' },
];

for (const fixture of FIXTURES) {
	const path = `${ROOT}/${fixture.dir}/${fixture.xcodeproj}`;
	const text = readFileSync(`${path}/project.pbxproj`, 'utf8');

	test(`${fixture.dir}: Duplicate Target adds a target that Delete Target removes without a trace`, () => {
		const project = load(text, path);
		for (const name of [fixture.host, fixture.tests]) {
			const source = project.targets.find((entry: any) => entry.name === name);
			const copy = duplicateTarget(project, source.id, `${name}Copy`);
			const next = load(copy.text, path);
			const created = next.targets.find((entry: any) => entry.id === copy.targetId);
			expect(created.name).toBe(`${name}Copy`);
			expect(next.objects[created.id].productReference).not.toBe(next.objects[source.id].productReference);
			expect(deleteTarget(next, created.id).text).toBe(text);
		}
	});

	test(`${fixture.dir}: Rename Target changes the name everywhere it appears and back again`, () => {
		const project = load(text, path);
		const source = project.targets.find((entry: any) => entry.name === fixture.host);
		const renamed = renameTarget(project, source.id, 'Renamed');
		expect(() => parse(renamed.text)).not.toThrow();
		const next = load(renamed.text, path);
		expect(next.targets.map((entry: any) => entry.name)).toContain('Renamed');
		expect(renamed.text).not.toContain(`${fixture.host}.app`);
		expect(renamed.text).toContain('Renamed.app');
		expect(renamed.text).not.toMatch(new RegExp(`PBXNativeTarget "${fixture.host}"`));
		const back = renameTarget(next, source.id, fixture.host);
		expect(back.text).toBe(text);
	});
}

test('a renamed test host keeps TEST_HOST pointing at the renamed product', () => {
	const path = `${ROOT}/ios-app/JourneyApp.xcodeproj`;
	const text = readFileSync(`${path}/project.pbxproj`, 'utf8');
	const project = load(text, path);
	const renamed = renameTarget(project, project.targets.find((entry: any) => entry.name === 'JourneyApp').id, 'Journey2').text;
	expect(renamed).toContain('TEST_HOST = "$(BUILT_PRODUCTS_DIR)/Journey2.app/Journey2";');
});

test('removing a target leaves unrelated project references and sibling files alone', () => {
	const path = `${ROOT}/ios-app/JourneyApp.xcodeproj`;
	const project = load(readFileSync(`${path}/project.pbxproj`, 'utf8'), path);
	const added = addTarget(project, 'widget', { name: 'Weather', host: 'JourneyApp', layout: 'classic' });
	const changed = added.text.replace('path = Info.plist;', 'path = Notes.txt;');
	const next = load(changed, path);
	const plan = deleteTarget(next, added.scheme.targetId);
	expect(plan.text).toContain('path = Notes.txt;');
	expect(plan.files).not.toContain(`${project.dir}/Weather`);
	expect(plan.files).not.toContain(`${project.dir}/Weather/Notes.txt`);
});

test('renaming a host with spaces updates the UI test configuration without modifying other settings', () => {
	const path = `${ROOT}/ios-app/JourneyApp.xcodeproj`;
	const project = load(readFileSync(`${path}/project.pbxproj`, 'utf8'), path);
	const id = project.targets.find((t: any) => t.name === 'JourneyApp').id;
	const added = addTarget(project, 'uiTest', { name: 'EndToEnd', host: 'JourneyApp' });
	const first = renameTarget(load(added.text, path), id, 'My App');
	const second = renameTarget(load(first.text, path), id, 'New App');
	expect(load(second.text, path).configurations(added.scheme.targetId)[0].settings.TEST_TARGET_NAME).toBe('New App');
});
