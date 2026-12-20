import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const { candidates } = require('../lib/lookup');
const { load } = require('../lib/pbxproj');
const text = readFileSync(`${import.meta.dir}/fixtures/pbx/groups.pbxproj`, 'utf8');
const project = load(text, '/w/GroupsApp.xcodeproj');

test('a file the project holds is found, with where it lives', () => {
	const [hit] = candidates([project], '/w/App/Models/Item.swift');
	expect(hit.kind).toBe('known');
	expect(hit.loc.kind).toBe('classic');
});

test('a new file in a classic group is a candidate for adding', () => {
	const [hit] = candidates([project], '/w/App/Models/New.swift');
	expect(hit.kind).toBe('new');
	expect(hit.hit.group.path).toBe('/w/App/Models');
});

test('a new file in a synchronized folder is known: nothing to add', () => {
	const [hit] = candidates([project], '/w/Kit/New.swift');
	expect(hit.kind).toBe('known');
	expect(hit.loc.kind).toBe('synced');
});

test('a file outside every group is not a candidate; a local package is skipped', () => {
	expect(candidates([project], '/elsewhere/x.swift')).toEqual([]);
	expect(candidates([project], '/w/Packages/Helpers/Sources/Helpers/Extra.swift')).toEqual([]);
});

test('with two projects the deeper group wins', () => {
	const other = load(text.replace('path = Models;', 'path = Models2;'), '/w/Other.xcodeproj');
	const list = candidates([other, project], '/w/App/Models/New.swift');
	expect(list.map((c: any) => c.project.name)).toEqual(['GroupsApp', 'Other']);
});
