import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const { load, productTypeLabel, requirementLabel } = require('../lib/pbxproj');
const text = readFileSync(`${import.meta.dir}/fixtures/pbx/groups.pbxproj`, 'utf8');
const DIR = '/w/GroupsApp.xcodeproj';

const names = (nodes: any[]) => nodes.map(node => `${node.kind}:${node.name}`);

test('the main group lists groups, a synchronized folder and Products as Xcode shows them', () => {
	const project = load(text, DIR);
	expect(names(project.children(project.mainGroup))).toEqual(['group:App', 'synced:Kit', 'group:Packages', 'group:Tests', 'group:Products']);
	const app = project.children(project.mainGroup)[0];
	expect(names(project.children(app.id))).toEqual(['file:GroupsApp.swift', 'group:Models', 'group:Views']);
});

test('nodes resolve to absolute paths through their groups', () => {
	const project = load(text, DIR);
	const app = project.children(project.mainGroup)[0];
	const views = project.children(app.id).find((node: any) => node.name === 'Views');
	expect(views.path).toBe('/w/App/Views');
	expect(project.children(views.id)[0].path).toBe('/w/App/Views/ContentView.swift');
	const products = project.children(project.mainGroup)[4];
	expect(project.children(products.id)[0].path).toBeUndefined();
});

test('targets carry a product type and members by phase', () => {
	const project = load(text, DIR);
	expect(project.targets.map((t: any) => [t.name, productTypeLabel(t.productType)])).toEqual([
		['GroupsApp', 'Application'],
		['GroupsAppTests', 'Unit Test Bundle'],
		['GroupsKit', 'Framework'],
	]);
	const found = project.locate('/w/App/Models/Item.swift');
	expect(found.kind).toBe('classic');
	expect(found.targets).toEqual([{ id: expect.any(String), name: 'GroupsApp', phase: 'sources' }]);
	expect(found.group.path).toBe('/w/App/Models');
});

test('a file in a synchronized folder is a member of the folder targets, minus exceptions', () => {
	const withException = text.replace(
		'explicitFileTypes = {',
		'exceptions = (\n\t\t\t\tAAAA00000000000000000001 /* Exceptions */,\n\t\t\t);\n\t\t\texplicitFileTypes = {',
	).replace(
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
	const project = load(withException, DIR);
	const a = project.locate('/w/Kit/Sub/Kit.swift');
	expect(a.kind).toBe('synced');
	expect(a.rel).toBe('Sub/Kit.swift');
	expect(a.targets.map((t: any) => [t.name, t.member])).toEqual([['GroupsKit', true]]);
	const b = project.locate('/w/Kit/Hidden.swift');
	expect(b.targets.map((t: any) => [t.name, t.member])).toEqual([['GroupsKit', false]]);
});

test('groupFor finds the nearest group whose folder holds a path', () => {
	const project = load(text, DIR);
	const hit = project.groupFor('/w/App/Models/New');
	expect(hit.group.path).toBe('/w/App/Models');
	expect(hit.rest).toEqual(['New']);
	expect(project.groupFor('/elsewhere/x')).toBeUndefined();
});

test('packages: local and remote with products and the targets that link them', () => {
	const withRemote = text.replace(
		'/* Begin XCLocalSwiftPackageReference section */',
		`/* Begin XCRemoteSwiftPackageReference section */
		BBBB00000000000000000001 /* XCRemoteSwiftPackageReference "Alamofire" */ = {
			isa = XCRemoteSwiftPackageReference;
			repositoryURL = "https://github.com/Alamofire/Alamofire.git";
			requirement = {
				kind = upToNextMajorVersion;
				minimumVersion = 5.8.0;
			};
		};
/* End XCRemoteSwiftPackageReference section */

/* Begin XCLocalSwiftPackageReference section */`,
	).replace(
		'/* Begin XCSwiftPackageProductDependency section */',
		`/* Begin XCSwiftPackageProductDependency section */
		BBBB00000000000000000002 /* Alamofire */ = {
			isa = XCSwiftPackageProductDependency;
			package = BBBB00000000000000000001 /* XCRemoteSwiftPackageReference "Alamofire" */;
			productName = Alamofire;
		};`,
	).replace(
		'B20AFDCC4590E520281EAAC5 /* XCLocalSwiftPackageReference "Packages/Helpers" */,\n',
		'B20AFDCC4590E520281EAAC5 /* XCLocalSwiftPackageReference "Packages/Helpers" */,\n\t\t\t\tBBBB00000000000000000001 /* Alamofire */,\n',
	).replace(
		'packageProductDependencies = (\n\t\t\t);\n\t\t\tproductName = GroupsKit;',
		'packageProductDependencies = (\n\t\t\t\tBBBB00000000000000000002 /* Alamofire */,\n\t\t\t);\n\t\t\tproductName = GroupsKit;',
	);
	const project = load(withRemote, DIR);
	const packages = project.packages;
	expect(packages.map((p: any) => [p.kind, p.name, p.location])).toEqual([
		['local', 'Helpers', 'Packages/Helpers'],
		['remote', 'Alamofire', 'https://github.com/Alamofire/Alamofire.git'],
	]);
	expect(requirementLabel({ kind: 'upToNextMajorVersion', minimumVersion: '5.8.0' })).toBe('Up to Next Major 5.8.0');
	expect(packages[0].products).toEqual([{ name: 'Helpers', targets: ['GroupsApp'] }]);
	expect(packages[1].products).toEqual([{ name: 'Alamofire', targets: ['GroupsKit'] }]);
});

test('a broken file is an error with a line, not a crash', () => {
	expect(() => load('{ objects = ', DIR)).toThrow();
});
