import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const { Doc, entry } = require('../lib/pbxtext');
const { parse } = require('../lib/plist');

const FIXTURES = ['ios-app/JourneyApp.xcodeproj', 'ios-groups/GroupsApp.xcodeproj'].map(name => resolve(import.meta.dir, '../../../fixtures/swift', name, 'project.pbxproj'));

test('an object is written as Xcode writes it: isa first, keys sorted, single line for files', () => {
	const labels = new Map([['AAAAAAAAAAAAAAAAAAAAAAAA', 'Thing.swift']]);
	expect(entry('BBBBBBBBBBBBBBBBBBBBBBBB', { isa: 'PBXBuildFile', fileRef: 'AAAAAAAAAAAAAAAAAAAAAAAA', settings: { ATTRIBUTES: ['RemoveHeadersOnCopy'] } }, new Map([...labels, ['BBBBBBBBBBBBBBBBBBBBBBBB', 'Thing.swift in Sources']]))).toBe(
		'\t\tBBBBBBBBBBBBBBBBBBBBBBBB /* Thing.swift in Sources */ = {isa = PBXBuildFile; fileRef = AAAAAAAAAAAAAAAAAAAAAAAA /* Thing.swift */; settings = {ATTRIBUTES = (RemoveHeadersOnCopy, ); }; };\n',
	);
	expect(entry('CCCCCCCCCCCCCCCCCCCCCCCC', { isa: 'PBXGroup', children: ['AAAAAAAAAAAAAAAAAAAAAAAA'], path: 'My Group', sourceTree: '<group>' }, new Map([...labels, ['CCCCCCCCCCCCCCCCCCCCCCCC', 'My Group']]))).toBe(
		'\t\tCCCCCCCCCCCCCCCCCCCCCCCC /* My Group */ = {\n\t\t\tisa = PBXGroup;\n\t\t\tchildren = (\n\t\t\t\tAAAAAAAAAAAAAAAAAAAAAAAA /* Thing.swift */,\n\t\t\t);\n\t\t\tpath = "My Group";\n\t\t\tsourceTree = "<group>";\n\t\t};\n',
	);
});

for (const file of FIXTURES) {
	test(`${file.split('/').slice(-3, -2)[0]}: add and remove an object, a list item and a dictionary entry restore the bytes`, () => {
		const text = readFileSync(file, 'utf8');
		const doc = new Doc(text);
		const root = parse(text).value.rootObject;
		const id = doc.id('test');
		doc.addObject(id, { isa: 'PBXCopyFilesBuildPhase', buildActionMask: '2147483647', dstPath: '', dstSubfolderSpec: '13', files: [], name: 'Embed Foundation Extensions', runOnlyForDeploymentPostprocessing: '0' }, new Map([[id, 'Embed Foundation Extensions']]));
		doc.listAdd(root, ['targets'], `${id} /* Embed Foundation Extensions */`);
		doc.dictAdd(root, ['attributes', 'TargetAttributes'], id, '{\n\t\t\t\t\tProvisioningStyle = Automatic;\n\t\t\t\t}');
		expect(doc.text).not.toBe(text);
		expect(parse(doc.text).value.objects[id].name).toBe('Embed Foundation Extensions');
		expect(parse(doc.text).value.objects[root].targets).toContain(id);
		doc.dictRemove(root, ['attributes', 'TargetAttributes'], id);
		doc.listRemove(root, ['targets'], id);
		doc.removeObject(id);
		expect(doc.text).toBe(text);
	});
}
