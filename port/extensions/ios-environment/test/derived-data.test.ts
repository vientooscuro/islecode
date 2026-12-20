import { expect, test } from 'bun:test';
import { homedir } from 'node:os';
const derived = require('../lib/derived-data');

const DAY = 24 * 60 * 60 * 1000;

test("Xcode's folder name is the container's name and a 28-letter MD5 of its path", () => {
	// Checked against Xcode's own folders on a Mac; the paths here are made up.
	const hash = derived.pathHash('/Users/dev/src/App/App.xcworkspace');
	expect(hash).toMatch(/^[a-z]{28}$/);
	expect(hash).toBe(derived.pathHash('/Users/dev/src/App/App.xcworkspace'));
	expect(hash).not.toBe(derived.pathHash('/Users/dev/src/App-feature/App.xcworkspace'));
	expect(derived.projectFolder('/Users/dev/src/My App/My App.xcodeproj', '/dd')).toBe(`/dd/My_App-${derived.pathHash('/Users/dev/src/My App/My App.xcodeproj')}`);
	expect(derived.projectFolder('/w/App.xcworkspace', '/dd', '/w/build')).toBe('/w/build');
	expect(derived.projectFolder(undefined, '/dd')).toBeUndefined();
});

test('the DerivedData location follows Xcode: default, absolute custom, or relative to the container', () => {
	expect(derived.location('')).toBe(`${homedir()}/Library/Developer/Xcode/DerivedData`);
	expect(derived.location('/Volumes/Fast/DerivedData', '/w/App.xcodeproj')).toBe('/Volumes/Fast/DerivedData');
	expect(derived.location('DerivedData', '/w/ios/App.xcodeproj')).toBe('/w/ios/DerivedData');
});

test('cleaning old DerivedData picks project folders unused for N days, oldest first, keeping the open project', () => {
	const now = Date.UTC(2026, 11, 20);
	const entries = [
		{ name: 'App-aursaukzrcveircjuvtrjgbuncnx', mtimeMs: now - 30 * DAY },
		{ name: 'Other-aknotbukgvnbodbvtwodhcakoqx', mtimeMs: now - 3 * DAY },
		{ name: 'Old-ajlzpquabccrwodigsisckvwdqaj', mtimeMs: now - 90 * DAY },
		{ name: 'Kept-arqtzakvndjcueamodbjcstqrtyp', mtimeMs: now - 60 * DAY },
		{ name: 'ModuleCache.noindex', mtimeMs: now - 365 * DAY },
		{ name: 'Exactly-auimscpxjcodjmbaeolqsyarmoqb', mtimeMs: now - 14 * DAY },
	];
	expect(derived.olderThan(entries, 14, now, ['Kept-arqtzakvndjcueamodbjcstqrtyp']).map((e: any) => e.name)).toEqual([
		'Old-ajlzpquabccrwodigsisckvwdqaj', 'App-aursaukzrcveircjuvtrjgbuncnx', 'Exactly-auimscpxjcodjmbaeolqsyarmoqb',
	]);
	expect(derived.olderThan(entries, 100, now)).toEqual([]);
});

test('a folder that holds the workspace, the home folder or the disk is never cleaned', () => {
	const home = '/Users/dev';
	const root = '/Users/dev/src/App';
	expect(derived.safeToClean('/Users/dev/Library/Developer/Xcode/DerivedData/App-aursaukzrcveircjuvtrjgbuncnx', { root, home })).toBe(true);
	expect(derived.safeToClean('/Users/dev/src/App/build', { root, home })).toBe(true);
	for (const folder of ['/Users/dev/src/App', '/Users/dev/src', '/Users/dev', '/Users', '/', 'relative/build', '', undefined]) {
		expect(derived.safeToClean(folder, { root, home })).toBe(false);
	}
});

test('sizes read in decimal units from KiB, as Finder shows them', () => {
	expect(derived.formatSize(18100212)).toBe('18.5 GB');
	expect(derived.formatSize(128019132)).toBe('131 GB');
	expect(derived.formatSize(0)).toBe('0 B');
	expect(derived.formatSize(undefined)).toBe('unknown');
	expect(derived.gigabytes(9765625)).toBe(10);
});
