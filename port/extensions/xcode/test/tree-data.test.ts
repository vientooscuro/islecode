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
		readText: overrides.readText ?? (async () => ''),
	});
	return { instance, reads };
}
const labels = (items: any[]) => items.map(item => item.label);

function chain(tree: any, item: any) {
	const result = [];
	for (; item; item = tree.parent(item)) result.unshift(tree.describe(item));
	return result;
}

test('reveal returns the same parent chain before and after loading classic and synchronized groups', async () => {
	const { instance, reads } = tree();
	const classic = chain(instance, await instance.find('/w/App/Views/ContentView.swift'));
	const synced = chain(instance, await instance.find('/w/Kit/Sub/Deep.swift'));
	expect(labels(classic)).toEqual(['GroupsApp', 'App', 'Views', 'ContentView.swift']);
	expect(labels(synced)).toEqual(['GroupsApp', 'Kit', 'Sub', 'Deep.swift']);
	expect(await instance.find('/w/Kit/.hidden/Deep.swift')).toBeUndefined();
	expect(await instance.find('/w/App/Views/Unlisted.swift')).toBeUndefined();
	expect(reads).toEqual([]);
	for (const expected of [classic, synced]) {
		let item;
		for (const { id } of expected) {
			item = (await instance.children(item)).find((child: any) => instance.describe(child).id === id);
		}
		expect(chain(instance, item)).toEqual(expected);
	}
	expect(reads).toEqual(['/w/Kit', '/w/Kit/Sub']);
});

test('reveal follows the PBX groups of a custom editor inside a referenced asset catalog', async () => {
	const { instance } = tree({ text: text.replace('path = ContentView.swift;', 'name = Icons; path = ../Assets.xcassets;') });
	const catalog = await instance.find('/w/App/Assets.xcassets/Accent.colorset/Contents.json');
	expect(labels(chain(instance, catalog))).toEqual(['GroupsApp', 'App', 'Views', 'Icons']);
});

test('two projects referencing the same synchronized folder have distinct child handles', async () => {
	const instance = createTree({
		containers: () => [PROJECT, '/w/Other.xcodeproj'].map(path => ({ kind: 'project', path })),
		loadProject: async (path: string) => ({ project: load(text, path) }),
		readDir: async (dir: string) => dirs[dir],
	});
	const handles = new Set();
	for (const owner of await instance.children()) {
		const kit = (await instance.children(owner))[1];
		for (const child of await instance.children(kit)) {
			handles.add(instance.describe(child).id);
		}
	}
	expect(handles.size).toBe(6);
});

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

const resolved = 'xcshareddata/swiftpm/Package.resolved';
const pins = JSON.stringify({ version: 3, pins: [
	{ identity: 'kit', location: 'https://example.org/Kit.git', state: { version: '1.2.0' } },
	{ identity: 'abseil', location: 'https://example.org/abseil.git', state: { version: '2.3.4' } },
] });
const remoteText = text.replace('isa = XCLocalSwiftPackageReference;', 'isa = XCRemoteSwiftPackageReference; repositoryURL = "https://example.org/Kit.git";')
	.replace('productName = Helpers;', 'package = B20AFDCC4590E520281EAAC5; productName = Helpers;');

test('Package Dependencies merges resolved versions with editable products and read-only transitive packages', async () => {
	const { instance } = tree({ text: remoteText, readText: async (file: string) => file === `${PROJECT}/project.xcworkspace/${resolved}` ? pins : '' });
	const owner = (await instance.children())[0];
	const packages = await instance.children((await instance.children(owner)).at(-1));
	expect(packages.map(instance.describe).map((d: any) => [d.label, d.description, d.context])).toEqual([
		['abseil', '2.3.4', 'packageOther'], ['Kit', '1.2.0', 'package'],
	]);
	expect(labels((await instance.children(packages[1])).map(instance.describe))).toEqual(['Helpers']);
});

test('a single-project workspace shows pins even without PBX references and falls back after lockfile deletion', async () => {
	let shared = pins;
	const containers = [{ kind: 'workspace', path: '/w/Main.xcworkspace', name: 'Main' }];
	const instance = createTree({
		containers: () => containers,
		loadProject: async () => ({ project: load(text.replace('packageReferences =', 'ignored =').replaceAll('packageProductDependencies =', 'ignored ='), PROJECT) }),
		readText: async (file: string) => file.endsWith('contents.xcworkspacedata') ? '<Workspace><FileRef location="group:GroupsApp.xcodeproj"/></Workspace>' :
			file === `/w/Main.xcworkspace/${resolved}` ? shared : JSON.stringify({ version: 2, pins: [] }),
	});
	async function lastGroup() {
		const [workspace] = await instance.children();
		const [project] = await instance.children(workspace);
		return (await instance.children(project)).at(-1);
	}
	expect(labels((await instance.children(await lastGroup())).map(instance.describe))).toEqual(['abseil', 'Kit']);
	shared = '';
	instance.invalidate();
	expect((await lastGroup()).type).toBe('targets');
});

test('a shared workspace lists resolved packages once and only annotates each project\'s own dependencies', async () => {
	const instance = createTree({
		containers: () => [{ kind: 'workspace', path: '/w/Main.xcworkspace', name: 'Main' }],
		loadProject: async (path: string) => ({ project: load(path === PROJECT ? remoteText : text, path) }),
		readText: async (file: string) => file === `/w/Main.xcworkspace/${resolved}` ? pins :
			'<Workspace><FileRef location="group:GroupsApp.xcodeproj"/><FileRef location="group:Other.xcodeproj"/></Workspace>',
	});
	const [app, other, group] = await instance.children((await instance.children())[0]);
	expect(instance.describe(group).label).toBe('Package Dependencies');
	expect(labels((await instance.children(group)).map(instance.describe))).toEqual(['abseil', 'Kit']);
	const packages = async (project: any) => (await instance.children((await instance.children(project)).at(-1))).map(instance.describe);
	expect(await packages(app)).toMatchObject([{ label: 'Kit', description: '1.2.0' }]);
	expect(labels(await packages(other))).toEqual(['Helpers']);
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
	let reads = 0;
	const containers = [
		{ kind: 'workspace', path: '/w/Main.xcworkspace', name: 'Main' },
		{ kind: 'project', path: '/w/GroupsApp.xcodeproj', name: 'GroupsApp' },
		{ kind: 'project', path: '/w/Other.xcodeproj', name: 'Other' },
	];
	const instance = createTree({
		containers: () => containers,
		loadProject: async (path: string) => ({ project: load(text, path) }),
		readDir: async () => [],
		readText: async (file: string) => {
			if (file.endsWith('/Package.resolved')) return '';
			reads++;
			return '<Workspace><FileRef location = "group:GroupsApp.xcodeproj"/><FileRef location = "group:GroupsApp.xcodeproj"/><FileRef location = "group:Pods/Pods.xcodeproj"/></Workspace>';
		},
	});
	const roots = await instance.children(undefined);
	expect(roots.map(instance.describe).map((d: any) => d.label)).toEqual(['Main', 'Other']);
	expect((await instance.children(roots[0])).map(instance.describe).map((d: any) => d.label)).toEqual(['GroupsApp']);
	expect(labels(chain(instance, await instance.find('/w/App/GroupsApp.swift')))).toEqual(['Main', 'GroupsApp', 'App', 'GroupsApp.swift']);
	expect(reads).toBe(1);
	instance.invalidate();
	await instance.children();
	expect(reads).toBe(2);
});

test('a selected version within a Core Data bundle reveals the outer reference, not the version folder', async () => {
	const { instance } = tree({ text: text.replace('path = ContentView.swift;', 'name = Shop; path = ../Shop.xcdatamodeld;') });
	const item = await instance.find('/w/App/Shop.xcdatamodeld/Shop 2.xcdatamodel/contents');
	expect(labels(chain(instance, item))).toEqual(['GroupsApp', 'App', 'Views', 'Shop']);
});

test('synchronized bundle rows and reveal use the same resource and do not walk through the package', async () => {
	const files = ['Icons.xcassets', 'Shop.xcdatamodeld', 'Prices.xcdatamodel'];
	const instance = createTree({
		containers: () => [{ kind: 'project', path: PROJECT }],
		loadProject: async () => ({ project: load(text, PROJECT) }),
		readDir: async () => files.map(name => ({ name, dir: true })),
	});
	const kit = (await instance.children((await instance.children())[0]))[1];
	const rows = (await instance.children(kit)).map(instance.describe);
	for (const rel of ['Icons.xcassets/Foo.imageset/Contents.json', 'Shop.xcdatamodeld/Shop 2.xcdatamodel/contents', 'Prices.xcdatamodel/contents']) {
		const selected = await instance.find(`/w/Kit/${rel}`);
		const row = instance.describe(selected);
		expect(rows).toContainEqual(row);
		expect(row.path).toBe(`/w/Kit/${rel.split('/')[0]}`);
		expect(row.openable).toBe(true);
		expect(row.collapsible).toBe('none');
	}
});
