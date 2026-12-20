import { expect, test } from 'bun:test';
const p = require('../lib/paths');

test('a folder reached through /tmp maps its other spelling onto the one the editor shows', () => {
	expect(p.aliasSourceMap({ roots: ['/private/tmp/app'], realpath: (path: string) => path })).toEqual([['/tmp/app', '/private/tmp/app']]);
	expect(p.aliasSourceMap({ roots: ['/tmp/app'], realpath: () => '/private/tmp/app' })).toEqual([['/private/tmp/app', '/tmp/app']]);
	expect(p.aliasSourceMap({ roots: ['/var/folders/ab/app'], realpath: path => path })).toEqual([['/private/var/folders/ab/app', '/var/folders/ab/app']]);
});

test('a symlinked folder maps its target', () => {
	expect(p.aliasSourceMap({ roots: ['/Users/me/link'], realpath: () => '/Volumes/Work/real' })).toEqual([['/Volumes/Work/real', '/Users/me/link']]);
});

test('a plain folder needs no map, and every spelling is listed once', () => {
	expect(p.aliasSourceMap({ roots: ['/Users/me/app'], realpath: path => path })).toEqual([]);
	expect(p.aliasSourceMap({ roots: ['/tmp/app', '/tmp/app/App.xcodeproj'], realpath: path => (path.startsWith('/tmp') ? `/private${path}` : path) })).toEqual([
		['/private/tmp/app', '/tmp/app'],
		['/private/tmp/app/App.xcodeproj', '/tmp/app/App.xcodeproj'],
	]);
});

test('an unreadable path is skipped, not an error', () => {
	expect(p.aliasSourceMap({ roots: ['/gone'], realpath: () => { throw new Error('ENOENT'); } })).toEqual([]);
});

test('a map the user wrote is kept in front of ours', () => {
	expect(p.mergeSourceMap({ sourceMap: [['/a', '/b']] }, [['/c', '/d']])).toEqual([['/a', '/b'], ['/c', '/d']]);
	expect(p.mergeSourceMap({ sourceMap: { '/a': '/b' } }, [['/c', '/d']])).toEqual([['/a', '/b'], ['/c', '/d']]);
	expect(p.mergeSourceMap({}, [])).toBeUndefined();
});
