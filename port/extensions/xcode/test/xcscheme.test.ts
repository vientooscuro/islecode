import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const xcscheme = require('../lib/xcscheme');
const schemes = require('../lib/target-schemes');

const FIXTURE = readFileSync(resolve(import.meta.dir, '../../../fixtures/swift/ios-app/JourneyApp.xcodeproj/xcshareddata/xcschemes/JourneyApp.xcscheme'), 'utf8');
const NEW = { id: 'AAAAAAAAAAAAAAAAAAAAAAAA', name: 'Extra "Tests"', product: 'Extra.xctest' };

test('a standalone test bundle is a testable of its own scheme', async () => {
	const project = { path: '/w/App.xcodeproj', name: 'App' };
	const scheme = { targetId: NEW.id, name: 'LogicTests', product: 'LogicTests.xctest', kind: 'test', runnable: false };
	const [created] = await schemes.forNewTarget({ project, scheme, read: async () => undefined });
	expect(xcscheme.read(created.content).testTargets.map((item: any) => item.id)).toEqual([NEW.id]);
});

test('removing the first of two build entries keeps the list and the other entry intact', () => {
	const other = { id: 'BBBBBBBBBBBBBBBBBBBBBBBB', name: 'Other', product: 'Other.app' };
	const text = xcscheme.create({ container: 'App.xcodeproj', targets: [NEW, other], runnable: false });
	const changed = xcscheme.removeTarget(text, NEW.id);
	expect(changed).toBe(xcscheme.create({ container: 'App.xcodeproj', targets: [other], runnable: false }));
});

test('reads what Manage Schemes shows', () => {
	const model = xcscheme.read(FIXTURE);
	expect(model.buildTargets).toEqual([{ id: '9A5374EDF192C80BD0BDBF31', name: 'JourneyApp' }]);
	expect(model.testTargets.map((item: any) => item.name)).toEqual(['JourneyAppTests']);
	expect(model.arguments).toEqual([]);
});

test('a test entry is added and removed without touching the rest of the file', () => {
	const added = xcscheme.addTestable(FIXTURE, NEW, 'JourneyApp.xcodeproj');
	expect(xcscheme.read(added).testTargets.map((item: any) => item.id)).toContain(NEW.id);
	expect(added).toContain('BlueprintName = "Extra &quot;Tests&quot;"');
	expect(xcscheme.removeTarget(added, NEW.id)).toBe(FIXTURE);
	expect(xcscheme.addTestable(added, NEW, 'JourneyApp.xcodeproj')).toBe(added);
});

test('arguments, environment and test plans are replaced as blocks and can be emptied again', () => {
	const withArgs = xcscheme.setArguments(FIXTURE, [{ argument: '-verbose "x" <y>', enabled: true }, { argument: '-quiet', enabled: false }]);
	const withEnv = xcscheme.setEnvironment(withArgs, [{ key: 'A', value: 'b&c', enabled: true }]);
	const model = xcscheme.read(withEnv);
	expect(model.arguments).toEqual([{ argument: '-verbose "x" <y>', enabled: true }, { argument: '-quiet', enabled: false }]);
	expect(model.environment).toEqual([{ key: 'A', value: 'b&c', enabled: true }]);
	expect(xcscheme.setEnvironment(withEnv, [])).toBe(withArgs);
	expect(xcscheme.setArguments(withArgs, [])).toBe(FIXTURE);
	const plans = xcscheme.setTestPlans(FIXTURE, [{ reference: 'container:Plans/All.xctestplan', default: true }]);
	expect(xcscheme.read(plans).testPlans).toEqual([{ reference: 'container:Plans/All.xctestplan', default: true }]);
	expect(xcscheme.setTestPlans(plans, [])).toBe(FIXTURE);
});

test('a created scheme reads back and a scheme of one target is deleted with it', async () => {
	const project = { path: '/w/App.xcodeproj', name: 'App' };
	const scheme = { targetId: NEW.id, name: 'Widget', product: 'Widget.appex', kind: 'extension', runnable: false };
	const [created] = await schemes.forNewTarget({ project, scheme, read: async () => undefined });
	expect(created.path).toBe('/w/App.xcodeproj/xcshareddata/xcschemes/Widget.xcscheme');
	expect(xcscheme.read(created.content).buildTargets).toEqual([{ id: NEW.id, name: 'Widget' }]);
	const changes = schemes.forDeletedTarget({ schemes: [{ path: created.path, text: created.content }, { path: '/w/other.xcscheme', text: FIXTURE }], targetId: NEW.id, targetName: 'Widget' });
	expect(changes).toEqual([{ path: created.path, content: undefined }]);
});

test('a test target joins the scheme of its host, or gets a host scheme', async () => {
	const project = { path: '/w/App.xcodeproj', name: 'App' };
	const scheme = { targetId: NEW.id, name: 'AppTests', product: 'AppTests.xctest', kind: 'test', hostId: 'BBBBBBBBBBBBBBBBBBBBBBBB', hostName: 'App' };
	const [joined] = await schemes.forNewTarget({ project, scheme, hostProduct: 'App.app', read: async () => FIXTURE });
	expect(xcscheme.read(joined.content).testTargets.map((item: any) => item.id)).toContain(NEW.id);
	const [fresh] = await schemes.forNewTarget({ project, scheme, hostProduct: 'App.app', read: async () => undefined });
	const model = xcscheme.read(fresh.content);
	expect(model.buildTargets[0].name).toBe('App');
	expect(model.testTargets[0].name).toBe('AppTests');
});

test('edits preserve adjacent actions and attributes in a compact scheme', () => {
	const text = xcscheme.create({ container: 'App.xcodeproj', targets: [NEW], testTargets: [NEW], runnable: false }).replace(/>\s+</g, '><').replaceAll(' = ', '=').trim();
	const changed = xcscheme.removeTestable(text, NEW.id);
	expect(changed).toContain('<Testables></Testables>');
	expect(xcscheme.read(changed).buildTargets).toHaveLength(1);
	const added = xcscheme.addTestable(changed, NEW, 'App.xcodeproj');
	const args = xcscheme.setArguments(added, [{ argument: '-first' }]);
	const plans = xcscheme.setTestPlans(args, [{ reference: 'container:Tests.xctestplan' }]);
	const result = xcscheme.setArguments(plans, [{ argument: '-changed' }]);
	expect(result.trim()).toStartWith('<?xml');
	expect(result.trim()).toEndWith('</Scheme>');
	expect(result.match(/<Scheme\b/g)).toHaveLength(1);
	expect(xcscheme.read(result)).toMatchObject({
		testTargets: [{ id: NEW.id, name: NEW.name, skipped: false }],
		testPlans: [{ reference: 'container:Tests.xctestplan', default: false }],
		arguments: [{ argument: '-changed', enabled: true }],
	});
	expect(xcscheme.renameTarget(text, NEW.id, NEW.name, 'Renamed', NEW.product, 'Renamed.xctest')).not.toContain('Extra');
});

test('self-closing containers accept new entries without losing their siblings', () => {
	const text = '<Scheme><BuildAction><BuildActionEntries/></BuildAction><TestAction><Testables /></TestAction><LaunchAction buildConfiguration="Debug"/><ArchiveAction/></Scheme>';
	const built = xcscheme.addBuildEntry(text, NEW, 'App.xcodeproj');
	const tested = xcscheme.addTestable(built, NEW, 'App.xcodeproj');
	const changed = xcscheme.setEnvironment(tested, [{ key: 'USE_CACHE', value: 'NO' }]);
	expect(changed).toContain('</LaunchAction><ArchiveAction/>');
	expect(changed.match(/<Testables\b/g)).toHaveLength(1);
	const model = xcscheme.read(changed);
	expect(model.buildTargets[0].id).toBe(NEW.id);
	expect(model.testTargets[0].id).toBe(NEW.id);
	expect(model.environment[0].value).toBe('NO');
});

test('deleting a runnable removes its Run, Profile and macro references while preserving other targets', () => {
	const app = { id: 'BBBBBBBBBBBBBBBBBBBBBBBB', name: 'App', product: 'App.app' };
	const text = xcscheme.create({ container: 'App.xcodeproj', targets: [app, NEW], testTargets: [NEW], runnable: true });
	const changed = xcscheme.removeTarget(text, app.id);
	expect(changed).not.toContain(app.id);
	expect(xcscheme.read(changed).buildTargets[0].id).toBe(NEW.id);
	expect(xcscheme.read(changed).testTargets[0].id).toBe(NEW.id);
});
