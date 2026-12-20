import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { deletable } = require('../lib/delete-files');

const root = realpathSync(mkdtempSync(join(tmpdir(), 'xc-del-')));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const dir = join(root, 'proj');
const outside = join(root, 'outside');
const file = (path: string, text = 'x') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };
file(`${dir}/Own/A.swift`);
file(`${dir}/Own/Sub/B.swift`);
file(`${dir}/Shared/Used.swift`);
file(`${dir}/Shared/Mine.swift`);
file(`${dir}/Nested/Other.xcodeproj/project.pbxproj`);
file(`${dir}/Nested/Code.swift`);
file(`${dir}/Pkg/Package.swift`);
file(`${dir}/Repo/.git/HEAD`);
file(`${dir}/Repo/x.swift`);
file(`${outside}/Secret.swift`);
file(`${dir}/Plain.txt`);
mkdirSync(`${dir}/App.xcodeproj`, { recursive: true });
symlinkSync(outside, `${dir}/Link`);
symlinkSync(`${dir}/Own`, `${dir}/OwnAlias`);
file(`${outside}/Deep/C.swift`);
symlinkSync(`${outside}/Deep`, `${dir}/Own/Deep`);

const run = (candidates: string[], kept: string[] = []) => deletable({ dir, xcodeproj: `${dir}/App.xcodeproj`, candidates, kept });
const reasons = async (candidates: string[], kept: string[] = []) => Object.fromEntries((await run(candidates, kept)).refused.map((item: any) => [item.path.replace(`${dir}/`, ''), item.reason]));

test('a folder or a file that only the target owns is offered', async () => {
	const result = await run([`${dir}/Own`, `${dir}/Plain.txt`]);
	expect(result.allowed).toEqual([`${dir}/Own`, `${dir}/Plain.txt`]);
});

test('the project folder, its parents, the .xcodeproj, the workspace root and paths outside are refused', async () => {
	const found = await reasons([dir, root, '/', `${dir}/App.xcodeproj`, `${outside}/Secret.swift`, `${dir}/../outside`, 'relative/path', `${dir}/Missing`]);
	expect(Object.keys(found).length).toBe(8);
	expect((await run([dir, root, '/'])).allowed).toEqual([]);
});

test('a folder that holds a project, a workspace, a package or a VCS folder is refused', async () => {
	const found = await reasons([`${dir}/Nested`, `${dir}/Pkg`, `${dir}/Repo`, `${dir}/Repo/.git`, `${dir}/Pkg/Package.swift`]);
	expect(Object.keys(found)).toEqual(['Nested', 'Pkg', 'Repo', 'Repo/.git', 'Pkg/Package.swift']);
});

test('a symlink, and a path reached through one, is refused', async () => {
	const found = await reasons([`${dir}/Link`, `${dir}/Link/Secret.swift`, `${dir}/OwnAlias`, `${dir}/OwnAlias/A.swift`, `${dir}/Own/Deep`, `${dir}/Own/Deep/C.swift`]);
	expect(Object.keys(found).length).toBe(6);
	expect((await run([`${dir}/Link/Secret.swift`])).allowed).toEqual([]);
});

test('a path that another target or group still references is refused', async () => {
	const found = await reasons([`${dir}/Shared`, `${dir}/Shared/Mine.swift`, `${dir}/Own`], [`${dir}/Shared/Used.swift`, `${dir}/Own/Sub`]);
	expect(Object.keys(found)).toEqual(['Shared', 'Own']);
	expect((await run([`${dir}/Shared/Mine.swift`], [`${dir}/Shared/Used.swift`])).allowed).toEqual([`${dir}/Shared/Mine.swift`]);
});

test('the project folder is anchored at the project package, even with projectDirPath', async () => {
	const result = await deletable({ dir: outside, xcodeproj: `${dir}/App.xcodeproj`, candidates: [`${outside}/Secret.swift`] });
	expect(result.allowed).toEqual([]);
});

test('an alias of a kept file and descendants of protected folders stay in place', async () => {
	const result = await run([`${dir}/Own`, `${dir}/Repo/.git/HEAD`, `${dir}/Nested/Other.xcodeproj/project.pbxproj`], [`${dir}/OwnAlias/A.swift`]);
	expect(result.allowed).toEqual([]);
});
