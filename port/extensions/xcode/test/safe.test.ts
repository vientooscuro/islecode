import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { readFileSync } from 'node:fs';

const { projectPath, absolutePath, cliArgs, insideWorkspace } = require('../lib/safe');
const { load } = require('../lib/pbxproj');
const text = readFileSync(`${import.meta.dir}/fixtures/pbx/groups.pbxproj`, 'utf8');

test('projectPath: always absolute and normalized, never starting with a dash', () => {
	expect(projectPath('-a', '/w')).toBe('/w/-a');
	expect(projectPath('--help', '/w')).toBe('/w/--help');
	expect(projectPath('../../etc/passwd', '/w/p')).toBe('/etc/passwd');
	expect(projectPath('/abs/x', '/w')).toBe('/abs/x');
	expect(projectPath('a/./b//c', '/w')).toBe('/w/a/b/c');
});

test('projectPath refuses NUL, empty and non-strings', () => {
	expect(projectPath('a\0b', '/w')).toBeUndefined();
	expect(projectPath('', '/w')).toBeUndefined();
	expect(projectPath(undefined, '/w')).toBeUndefined();
	expect(projectPath('x', '')).toBeUndefined();
});

test('absolutePath accepts only absolute paths without NUL', () => {
	const root = parse(import.meta.dir).root;
	expect(absolutePath(join(root, 'w', 'a'))).toBe(join(root, 'w', 'a'));
	expect(absolutePath(root + 'w/../x')).toBe(join(root, 'x'));
	expect(absolutePath('-a')).toBeUndefined();
	expect(absolutePath('rel/x')).toBeUndefined();
	expect(absolutePath(root + 'w/\0')).toBeUndefined();
});

test('cliArgs puts options as --flag=value before -- and the names after it', () => {
	expect(cliArgs(['pbxproj', 'fileref', 'add'], { '--group': 'G1', '--type': 'sourcecode.swift' }, ['-x.swift', '--target'])).toEqual([
		'pbxproj', 'fileref', 'add', '--group=G1', '--type=sourcecode.swift', '--', '-x.swift', '--target',
	]);
	expect(cliArgs(['pbxproj', 'group', 'add'], { '--parent': '-evil', '--flag': true }, ['-n'])).toEqual(['pbxproj', 'group', 'add', '--parent=-evil', '--flag', '--', '-n']);
	expect(cliArgs(['x'], { '--target': ['A', '-B'] }, [])).toEqual(['x', '--target=A', '--target=-B']);
});

test('a hostile project: every resolved path is absolute, normalized, and none starts with a dash', () => {
	const hostile = text
		.replace('path = App;', 'path = "-a";')
		.replace('path = Models;', 'path = "../../../etc";')
		.replace('path = Views;', 'path = "";')
		.replace('path = Item.swift;', 'path = "x\\U0000y";')
		.replace('path = ContentView.swift;', 'path = "--help";');
	const project = load(hostile, '/w/GroupsApp.xcodeproj');
	for (const [, resolved] of project.paths) {
		if (resolved !== undefined) {
			expect(resolved.startsWith('/')).toBe(true);
			expect(resolved).not.toContain('\0');
			expect(resolved).not.toMatch(/(^|\/)\.\.(\/|$)/);
		}
	}
	const app = project.children(project.mainGroup)[0];
	expect(app.path).toBe('/w/-a');
	const models = project.children(app.id)[1];
	expect(models.path).toBe('/etc');
	const views = project.children(app.id)[2];
	expect(views.path).toBeUndefined();
	expect(project.children(views.id).map((n: any) => n.path)).toEqual([undefined]);
	expect(project.children(models.id)[0].path).toBeUndefined();
});

test('insideWorkspace resolves symlinks before it decides', async () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), 'xc-safe-')));
	const ws = join(base, 'ws');
	const outside = join(base, 'outside');
	mkdirSync(ws);
	mkdirSync(outside);
	writeFileSync(join(outside, 'secret.swift'), '');
	writeFileSync(join(ws, 'ok.swift'), '');
	symlinkSync(outside, join(ws, 'link'));
	try {
		expect(await insideWorkspace(join(ws, 'ok.swift'), [ws])).toBe(true);
		expect(await insideWorkspace(join(ws, 'new.swift'), [ws])).toBe(true);
		expect(await insideWorkspace(join(ws, 'link', 'secret.swift'), [ws])).toBe(false);
		expect(await insideWorkspace(join(ws, '..', 'outside', 'secret.swift'), [ws])).toBe(false);
		expect(await insideWorkspace(`${ws}-sibling/x`, [ws])).toBe(false);
		expect(await insideWorkspace(base, [ws])).toBe(false);
		expect(await insideWorkspace(join(ws, 'ok.swift'), [])).toBe(false);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
});

test('a symlink out of the workspace is outside, also when what it names does not exist yet', async () => {
	const { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } = require('node:fs');
	const { insideWorkspace } = require('../lib/safe');
	const root = realpathSync(mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'safe-')));
	const [work, out] = [`${root}/work`, `${root}/out`];
	mkdirSync(`${work}/sub`, { recursive: true });
	mkdirSync(out);
	symlinkSync(`${out}/new.txt`, `${work}/dangling.txt`);
	symlinkSync(`${out}/later`, `${work}/folder`);
	symlinkSync('../out/relative.txt', `${work}/relative.txt`);
	symlinkSync(`${work}/loop-b`, `${work}/loop-a`);
	symlinkSync(`${work}/loop-a`, `${work}/loop-b`);
	symlinkSync(`${work}/sub/new.txt`, `${work}/inner.txt`);
	const inside = (name: string) => insideWorkspace(`${work}/${name}`, [work]);
	expect(await Promise.all(['dangling.txt', 'folder/file.txt', 'relative.txt', 'loop-a'].map(inside))).toEqual([false, false, false, false]);
	expect(await Promise.all(['new.txt', 'sub/deep/new.txt', 'inner.txt'].map(inside))).toEqual([true, true, true]);
	rmSync(root, { recursive: true, force: true });
});
