import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const { load } = require('../lib/pbxproj');
const { addModel, addVersion, setCurrent, removeModel, reconcile, setMembership } = require('../lib/pbxversioned');

const path = resolve(import.meta.dir, '../../../fixtures/swift/ios-groups/GroupsApp.xcodeproj');
const text = readFileSync(`${path}/project.pbxproj`, 'utf8');
const project = load(text, path);
const app = project.targets.find((target: any) => target.name === 'GroupsApp');
const folder = `${project.dir}/App/Models/Store.xcdatamodeld`;

test('a model with two versions joins the group and the Sources phase, and comes out again byte for byte', () => {
	const added = addModel(project, { folder, versions: ['Store.xcdatamodel', 'Store 2.xcdatamodel'], current: 'Store 2.xcdatamodel', targetIds: [app.id] });
	const next = load(added.text, path);
	const group = next.objects[added.groupId];
	expect(group).toMatchObject({ isa: 'XCVersionGroup', versionGroupType: 'wrapper.xcdatamodel', path: 'Store.xcdatamodeld' });
	expect(group.children.length).toBe(2);
	expect(next.objects[group.currentVersion].path).toBe('Store 2.xcdatamodel');
	expect(next.members.get(added.groupId)?.map((member: any) => member.name)).toEqual(['GroupsApp']);
	expect(next.locate(folder)).toBeTruthy();
	expect(removeModel(next, added.groupId).text).toBe(text);
});

test('a new version is added and may become current; the current version can be set back', () => {
	const added = addModel(project, { folder, versions: ['Store.xcdatamodel'], current: 'Store.xcdatamodel', targetIds: [app.id] });
	const one = load(added.text, path);
	const second = addVersion(one, added.groupId, 'Store 2.xcdatamodel', true);
	const two = load(second.text, path);
	expect(two.objects[two.objects[added.groupId].currentVersion].path).toBe('Store 2.xcdatamodel');
	expect(two.objects[added.groupId].children.length).toBe(2);
	const back = setCurrent(two, added.groupId, one.objects[added.groupId].children[0]);
	expect(load(back.text, path).objects[added.groupId].currentVersion).toBe(one.objects[added.groupId].children[0]);
	expect(removeModel(two, added.groupId).text).toBe(text);
});

test('names that are not model names, a folder outside every group, and a duplicate are refused', () => {
	expect(() => addModel(project, { folder: `${project.dir}/App/Models/../x.xcdatamodeld`, versions: ['x.xcdatamodel'], current: 'x.xcdatamodel' })).toThrow();
	expect(() => addModel(project, { folder, versions: ['../Evil.xcdatamodel'], current: '../Evil.xcdatamodel' })).toThrow('not a .xcdatamodel name');
	expect(() => addModel(project, { folder: `${project.dir}/Nowhere/Deep/S.xcdatamodeld`, versions: ['S.xcdatamodel'], current: 'S.xcdatamodel' })).toThrow('not inside a group');
	const added = addModel(project, { folder, versions: ['Store.xcdatamodel'], current: 'Store.xcdatamodel' });
	expect(() => addModel(load(added.text, path), { folder, versions: ['Store.xcdatamodel'], current: 'Store.xcdatamodel' })).toThrow('already in the project');
});

test('reconcile follows the folder: new versions, gone versions, the current one from .xccurrentversion', () => {
	const added = addModel(project, { folder, versions: ['Store.xcdatamodel', 'Store 2.xcdatamodel'], current: 'Store.xcdatamodel', targetIds: [app.id] });
	const one = load(added.text, path);
	const same = reconcile(one, added.groupId, { versions: ['Store.xcdatamodel', 'Store 2.xcdatamodel'], current: 'Store.xcdatamodel' });
	expect(same.changed).toBe(false);
	const grown = reconcile(one, added.groupId, { versions: ['Store.xcdatamodel', 'Store 2.xcdatamodel', 'Store 3.xcdatamodel'], current: 'Store 3.xcdatamodel' });
	const three = load(grown.text, path);
	expect(three.objects[added.groupId].children.length).toBe(3);
	expect(three.objects[three.objects[added.groupId].currentVersion].path).toBe('Store 3.xcdatamodel');
	const shrunk = reconcile(three, added.groupId, { versions: ['Store 2.xcdatamodel'], current: 'Store 3.xcdatamodel' });
	const two = load(shrunk.text, path);
	expect(two.objects[added.groupId].children.map((id: string) => two.objects[id].path)).toEqual(['Store 2.xcdatamodel']);
	expect(two.objects[two.objects[added.groupId].currentVersion].path).toBe('Store 2.xcdatamodel');
	expect(removeModel(two, added.groupId).text).toBe(text);
});

test('membership adds and removes the build entries of targets', () => {
	const added = addModel(project, { folder, versions: ['Store.xcdatamodel'], current: 'Store.xcdatamodel', targetIds: [] });
	const bare = load(added.text, path);
	expect(bare.members.get(added.groupId)).toBeUndefined();
	const member = load(setMembership(bare, added.groupId, [app.id]).text, path);
	expect(member.members.get(added.groupId)?.map((entry: any) => entry.name)).toEqual(['GroupsApp']);
	expect(setMembership(member, added.groupId, []).text).toBe(added.text);
});
