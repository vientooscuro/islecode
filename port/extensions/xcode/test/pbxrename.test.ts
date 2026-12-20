import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const { renameReference, renameExceptions } = require('../lib/pbxrename');
const { load } = require('../lib/pbxproj');
const text = readFileSync(`${import.meta.dir}/fixtures/pbx/groups.pbxproj`, 'utf8');
const DIR = '/w/GroupsApp.xcodeproj';
const ITEM = '905D32F49411FF404BDC7DA3';

const changedLines = (a: string, b: string) => {
	const left = a.split('\n');
	const right = b.split('\n');
	expect(right.length).toBe(left.length);
	return right.map((line, i) => (line === left[i] ? undefined : [left[i].trim(), line.trim()])).filter(Boolean);
};

test('renaming a file changes its path and the comments naming it, nothing else', () => {
	const project = load(text, DIR);
	const next = renameReference(project, ITEM, 'Thing.swift');
	const diff = changedLines(text, next) as string[][];
	expect(diff.map(([, line]) => line)).toEqual([
		'85C736C5C9E2A1CA56DE1957 /* Thing.swift in Sources */ = {isa = PBXBuildFile; fileRef = 905D32F49411FF404BDC7DA3 /* Thing.swift */; };',
		'905D32F49411FF404BDC7DA3 /* Thing.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = Thing.swift; sourceTree = "<group>"; };',
		'905D32F49411FF404BDC7DA3 /* Thing.swift */,',
		'85C736C5C9E2A1CA56DE1957 /* Thing.swift in Sources */,',
	]);
	const renamed = load(next, DIR);
	expect(renamed.locate('/w/App/Models/Thing.swift').targets.map((t: any) => t.name)).toEqual(['GroupsApp']);
	expect(renamed.locate('/w/App/Models/Item.swift')).toBeUndefined();
});

test('a new name that needs quoting is quoted', () => {
	const next = renameReference(load(text, DIR), ITEM, 'My Item.swift');
	expect(next).toContain('path = "My Item.swift";');
});

test('renaming a group changes its path', () => {
	const project = load(text, DIR);
	const models = project.children(project.children(project.mainGroup)[0].id)[1];
	const next = renameReference(project, models.id, 'Entities');
	expect((changedLines(text, next) as string[][]).length).toBe(3);
	expect(load(next, DIR).locate('/w/App/Entities/Item.swift').kind).toBe('classic');
});

test('a node whose own path is not the old name is refused, not guessed', () => {
	expect(() => renameReference(load(text, DIR), 'NOPE', 'x')).toThrow(/not in the project/);
});

test('membership exceptions follow a renamed file and a renamed folder', () => {
	const withExceptions = text.replace('explicitFileTypes = {', 'exceptions = (\n\t\t\t\tAAAA00000000000000000001 /* Exceptions */,\n\t\t\t);\n\t\t\texplicitFileTypes = {').replace(
		'/* Begin PBXFileSystemSynchronizedRootGroup section */',
		`/* Begin PBXFileSystemSynchronizedBuildFileExceptionSet section */
		AAAA00000000000000000001 /* Exceptions */ = {
			isa = PBXFileSystemSynchronizedBuildFileExceptionSet;
			membershipExceptions = (
				Hidden.swift,
				Sub/Deep.swift,
				"Sub/My File.swift",
			);
			target = BF1779116A717175132470B8 /* GroupsKit */;
		};
/* End PBXFileSystemSynchronizedBuildFileExceptionSet section */

/* Begin PBXFileSystemSynchronizedRootGroup section */`,
	);
	const project = load(withExceptions, DIR);
	const root = project.synced[0].id;
	const a = renameExceptions(project, root, 'Hidden.swift', 'Shown.swift');
	expect(a).toContain('\t\t\t\tShown.swift,');
	expect(a).not.toContain('Hidden.swift');
	const b = renameExceptions(project, root, 'Sub', 'Inner');
	expect(b).toContain('Inner/Deep.swift,');
	expect(b).toContain('"Inner/My File.swift",');
	expect(b).toContain('Hidden.swift,');
	expect(renameExceptions(project, root, 'Nothing', 'x')).toBe(withExceptions);
});
