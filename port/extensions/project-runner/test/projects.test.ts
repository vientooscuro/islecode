import { expect, test } from 'bun:test';
import { disk } from './fake';

const { detect, candidates, select } = require('../lib/projects');

const node = JSON.stringify({ scripts: { start: 'node .' } });

test('every marker names its kind', async () => {
	const cases: [string, string, string][] = [
		['cargo', 'Cargo.toml', ''], ['swift', 'Package.swift', ''], ['cmake', 'CMakeLists.txt', ''], ['make', 'Makefile', ''], ['make', 'GNUmakefile', ''],
		['node', 'package.json', node], ['go', 'go.mod', ''], ['dotnet', 'App.csproj', ''], ['dotnet', 'App.sln', ''], ['gradle', 'build.gradle.kts', ''],
		['gradle', 'settings.gradle', ''], ['maven', 'pom.xml', ''], ['python', 'pyproject.toml', ''], ['python', 'manage.py', ''], ['zig', 'build.zig', ''],
		['flutter', 'pubspec.yaml', 'dependencies:\n  flutter:\n    sdk: flutter\n'],
	];
	for (const [kind, file, text] of cases) {
		expect((await detect(disk({ [`/w/${file}`]: text }), '/w'))?.kind, file).toBe(kind);
	}
	expect(await detect(disk({ '/w/pubspec.yaml': 'name: plain', '/w/README.md': '' }), '/w')).toBeUndefined();
});

test('a language tool wins over package.json and both over make', async () => {
	const kind = async (files: Record<string, string>) => (await detect(disk(files), '/w')).kind;
	expect(await kind({ '/w/Makefile': '', '/w/Cargo.toml': '', '/w/package.json': node })).toBe('cargo');
	expect(await kind({ '/w/Makefile': '', '/w/package.json': node })).toBe('node');
	expect(await kind({ '/w/Makefile': '', '/w/go.mod': '' })).toBe('go');
	expect(await kind({ '/w/Makefile': '', '/w/package.json': '{"devDependencies":{}}' })).toBe('make');
	expect((await detect(disk({ '/w/package.json': '{}' }), '/w')).weak).toBe(true);
	expect(await kind({ '/w/main.py': '' })).toBe('python');
	expect(await kind({ '/w/main.py': '', '/w/Makefile': '' })).toBe('make');
});

test('candidates are the folders and their children, never dependencies or output', async () => {
	const fs = disk({
		'/w/Cargo.toml': '', '/w/web/package.json': node, '/w/node_modules/package.json': node, '/w/target/Cargo.toml': '',
		'/w/.hidden/Cargo.toml': '', '/w/build/CMakeLists.txt': '', '/w/web/deep/Cargo.toml': '',
	});
	expect((await candidates(fs, ['/w'])).map((item: any) => item.dir)).toEqual(['/w', '/w/web']);
});

test("the active file's project wins, the nearest one above it", async () => {
	const fs = disk({ '/w/Cargo.toml': '', '/w/a/b/c/package.json': node, '/w/a/b/c/src/x.js': '', '/w/node_modules/x/package.json': node });
	const of = async (file?: string) => (await select(fs, { roots: ['/w'], file, ask: () => { throw new Error('asked'); } })).dir;
	expect(await of('/w/a/b/c/src/x.js')).toBe('/w/a/b/c');
	expect(await of('/w/node_modules/x/index.js')).toBe('/w');
	expect(await of('/elsewhere/x.js')).toBe('/w');
});

test('the only root project, else the remembered one, else asked', async () => {
	const fs = disk({ '/w/one/Cargo.toml': '', '/w/two/go.mod': '' });
	const asked: string[][] = [];
	const ask = async (all: any[]) => (asked.push(all.map(item => item.dir)), all[1]);
	expect((await select(fs, { roots: ['/w'], ask })).dir).toBe('/w/two');
	expect((await select(fs, { roots: ['/w'], remembered: '/w/one', ask })).dir).toBe('/w/one');
	expect(asked).toEqual([['/w/one', '/w/two']]);
	expect(await select(fs, { roots: ['/w'], ask: async () => undefined })).toBeNull();
	await fs.write('/w/package.json', node);
	expect((await select(fs, { roots: ['/w'], remembered: '/w/one', ask })).dir).toBe('/w');
	expect(await select(disk({ '/w/a.txt': '' }), { roots: ['/w'], ask })).toBeUndefined();
});

test('a tooling package.json does not hide the project beside it', async () => {
	const fs = disk({ '/w/package.json': '{}', '/w/app/Cargo.toml': '', '/w/x.md': '' });
	expect((await select(fs, { roots: ['/w'], file: '/w/x.md' })).dir).toBe('/w/app');
});
