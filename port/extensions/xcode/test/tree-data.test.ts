import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const { createTree } = require('../lib/tree-data');
const { load } = require('../lib/pbxproj');
const text = readFileSync(`${import.meta.dir}/fixtures/pbx/groups.pbxproj`, 'utf8');
const PROJECT = '/w/GroupsApp.xcodeproj';

const dirs: Record<string, { name: string; dir: boolean }[]> = {
	'/w/Kit': [{ name: 'Sub', dir: true }, { name: '.DS_Store', dir: false }, { name: 'Kit.swift', dir: false }, { name: 'Hidden.swift', dir: false }],
	'/w/Kit/Sub': [{ name: 'Deep.swift', dir: false }],
};

function tree(overrides: any = {}) {
	const reads: string[] = [];
	const instance = createTree({
		containers: () => [{ kind: 'project', path: PROJECT, name: 'GroupsApp' }],
		loadProject: async (path: string) => ({ project: load(overrides.text ?? text, path) }),
		readDir: async (dir: string) => (reads.push(dir), dirs[dir] ?? []),
		readText: async () => '',
	});
	return { instance, reads };
}
const labels = (items: any[]) => items.map(item => item.label);

test('the root lists the project; the project lists groups, then targets and packages', async () => {
	const { instance } = tree();
	const roots = await instance.children(undefined);
	expect(labels(roots.map(instance.describe))).toEqual(['GroupsApp']);
	const children = await instance.children(roots[0]);
	expect(labels(children.map(instance.describe))).toEqual(['App', 'Kit', 'Packages', 'Tests', 'Products', 'Targets', 'Package Dependencies']);
});

test('targets show their product type and packages their location', async () => {
	const { instance } = tree();
	const project = (await instance.children((await instance.children(undefined))[0]));
	const targets = await instance.children(project.find((e: any) => e.type === 'targets'));
	expect(targets.map(instance.describe).map((d: any) => [d.label, d.description])).toEqual([
		['GroupsApp', 'Application'],
		['GroupsAppTests', 'Unit Test Bundle'],
		['GroupsKit', 'Framework'],
	]);
	const packages = await instance.children(project.find((e: any) => e.type === 'packages'));
	expect(packages.map(instance.describe).map((d: any) => [d.label, d.description])).toEqual([['Helpers', 'Local · Packages/Helpers']]);
	const products = await instance.children(packages[0]);
	expect(products.map(instance.describe).map((d: any) => [d.label, d.description])).toEqual([['Helpers', 'GroupsApp']]);
});

test('files open on click, groups do not; both carry their path', async () => {
	const { instance } = tree();
	const project = await instance.children((await instance.children(undefined))[0]);
	const app = project[0];
	const items = (await instance.children(app)).map(instance.describe);
	const file = items.find((i: any) => i.label === 'GroupsApp.swift');
	expect(file.path).toBe('/w/App/GroupsApp.swift');
	expect(file.collapsible).toBe('none');
	expect(file.openable).toBe(true);
	expect(items.find((i: any) => i.label === 'Models').collapsible).toBe('collapsed');
});

test('a synchronized folder reads its directory lazily: folders first, no dotfiles, exceptions marked', async () => {
	const withException = text.replace('explicitFileTypes = {', 'exceptions = (\n\t\t\t\tAAAA00000000000000000001 /* Exceptions */,\n\t\t\t);\n\t\t\texplicitFileTypes = {').replace(
		'/* Begin PBXFileSystemSynchronizedRootGroup section */',
		`/* Begin PBXFileSystemSynchronizedBuildFileExceptionSet section */
		AAAA00000000000000000001 /* Exceptions */ = {
			isa = PBXFileSystemSynchronizedBuildFileExceptionSet;
			membershipExceptions = (
				Hidden.swift,
			);
			target = BF1779116A717175132470B8 /* GroupsKit */;
		};
/* End PBXFileSystemSynchronizedBuildFileExceptionSet section */

/* Begin PBXFileSystemSynchronizedRootGroup section */`,
	);
	const { instance, reads } = tree({ text: withException });
	const project = await instance.children((await instance.children(undefined))[0]);
	const kit = project[1];
	expect(reads).toEqual([]);
	const entries = await instance.children(kit);
	expect(reads).toEqual(['/w/Kit']);
	const described = entries.map(instance.describe);
	expect(described.map((d: any) => [d.label, d.description ?? ''])).toEqual([['Sub', ''], ['Hidden.swift', 'Not in GroupsKit'], ['Kit.swift', '']]);
	expect(described[0].collapsible).toBe('collapsed');
	expect((await instance.children(entries[0])).map(instance.describe).map((d: any) => d.path)).toEqual(['/w/Kit/Sub/Deep.swift']);
});

test('a project that cannot be read shows why as its only child', async () => {
	const instance = createTree({
		containers: () => [{ kind: 'project', path: PROJECT, name: 'GroupsApp' }],
		loadProject: async () => ({ error: 'The file has a merge conflict (line 3)' }),
		readDir: async () => [],
		readText: async () => '',
	});
	const [root] = await instance.children(undefined);
	const [message] = await instance.children(root);
	expect(instance.describe(message).label).toBe('The file has a merge conflict (line 3)');
});

test('a workspace lists its projects, and a project it lists is not shown twice', async () => {
	const instance = createTree({
		containers: () => [
			{ kind: 'workspace', path: '/w/Main.xcworkspace', name: 'Main' },
			{ kind: 'project', path: '/w/GroupsApp.xcodeproj', name: 'GroupsApp' },
			{ kind: 'project', path: '/w/Other.xcodeproj', name: 'Other' },
		],
		loadProject: async (path: string) => ({ project: load(text, path) }),
		readDir: async () => [],
		readText: async () => '<Workspace><FileRef location = "group:GroupsApp.xcodeproj"></FileRef><FileRef location = "group:Pods/Pods.xcodeproj"></FileRef></Workspace>',
	});
	const roots = await instance.children(undefined);
	expect(roots.map(instance.describe).map((d: any) => d.label)).toEqual(['Main', 'Other']);
	expect((await instance.children(roots[0])).map(instance.describe).map((d: any) => d.label)).toEqual(['GroupsApp']);
});
