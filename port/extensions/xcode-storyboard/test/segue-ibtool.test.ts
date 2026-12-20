import { afterAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addSegue } from '../lib/codeconn';
import { newStoryboard } from '../lib/templates';
import { addObject, addScene } from '../lib/structure';
import { setConnection } from '../lib/connection-fields';
import { capture } from '../lib/exec';
import { readReport } from '../lib/ibtool';
import { openDocument } from '../lib/model';
import { parsePlist } from '../lib/plistread';
import { applyEdits, attr } from '../lib/xml';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());
const source = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const action = 'Sg1-01-jkl';
const child = 'Rl1-aa-bbb';
const unwind = 'Unw-00-abc';
const manual = 'Man-00-abc';
const exit = '<exit id="Ext-00-abc" userLabel="Exit" sceneMemberID="exit"/>';
const edit = (doc, id, field, value) => openDocument(applyEdits(doc.text, setConnection(doc, id, field, value)));

async function reopen(name: string, doc, fields: Record<string, string[]>) {
	const file = work.write(name + '.storyboard', doc.text);
	const written = join(work.dir, name + 'Saved.storyboard');
	const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--write', written,
		'--compile', join(work.dir, name + '.storyboardc'), file]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(readReport(result.stdout).issues.filter(i => i.type !== 'IBIssueTypeDeprecated')).toEqual([]);
	const query = Object.entries(fields).map(([kind, keys]) =>
		`<key>${kind}</key><array>${keys.map(key => `<string>${key}</string>`).join('')}</array>`).join('');
	const plist = work.write(name + '.plist', '<plist version="1.0"><dict>' + query + '</dict></plist>');
	const exported = await capture('xcrun', ['ibtool', '--export', plist, written]);
	expect(exported.code, exported.stdout + exported.stderr).toBe(0);
	return { values: parsePlist(exported.stdout)['com.apple.ibtool.document.export'], saved: openDocument(readFileSync(written, 'utf8')) };
}

test.skipIf(!hasIbtool)('ibtool retains a newly created Exit shared by a button and controller, and a custom segue', async () => {
	let doc = openDocument(newStoryboard());
	const next = edits => { doc = openDocument(applyEdits(doc.text, edits)); };
	const home = doc.initialViewController!;
	const detail = addScene(doc, 'viewController');
	next(detail.edits);
	const button = addObject(doc, detail.id, 'button');
	next(button.edits);
	for (const [from, identifier] of [[button.id, 'save'], [detail.id, 'cancel']]) {
		next(addSegue(doc, { from, kind: 'unwind', unwindAction: 'finish:', identifier }));
	}
	next(addSegue(doc, { kind: 'custom', from: home, to: detail.id, customClass: 'Slide', customModule: 'Demo', identifier: 'open' }));
	const { saved } = await reopen('Created', doc, { IBCocoaTouchStoryboardUnwindSegue: ['unwindAction'] });
	const targets = saved.objects.get(detail.id).scene.objects.filter(item => item.tag === 'exit');
	expect(targets).toHaveLength(1);
	for (const id of [button.id, detail.id]) {
		const link = saved.objects.get(id).connections.find(c => c.segueKind === 'unwind');
		expect(link.destination).toBe(targets[0].id);
		expect(attr(link.el, 'unwindAction')).toBe('finish:');
	}
	const custom = saved.objects.get(home).connections.find(c => c.identifier === 'open');
	expect(custom.segueKind).toBe('custom');
	expect(attr(custom.el, 'customClass')).toBe('Slide');
	expect(attr(custom.el, 'customModule')).toBe('Demo');
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens action and child creators, unwind, and the custom Commit behind an inherited Preview', async () => {
	const connection = `<segue destination="Ext-00-abc" kind="unwind" unwindAction="done:" identifier="return" id="${unwind}"/>`;
	let doc = openDocument(source.replace('</tableViewController>', '<connections>' + connection + '</connections></tableViewController>' + exit));
	doc = edit(doc, child, 'destinationCreationSelector', 'makeHome:');
	doc = edit(doc, action, 'destinationCreationSelector', 'makeDetail:sender:segueIdentifier:');
	doc = edit(doc, unwind, 'unwindAction', 'backToHome:');
	doc = edit(doc, unwind, 'customClass', 'GoBack');
	doc = edit(doc, unwind, 'customModule', 'Demo');
	doc = edit(doc, action, 'previewAndCommit', true);
	doc = edit(doc, action, 'commitMode', 'custom');
	doc = edit(doc, action, 'commitIdentifier', 'Open Detail');
	doc = edit(doc, action, 'commitKind', 'popoverPresentation');
	doc = edit(doc, action, 'commitAddPassthrough', 'Ttl-lb-001');
	doc = edit(doc, action, 'commitAddPassthrough', 'Lb2-01-stu');
	const { values, saved } = await reopen('Peek', doc, {
		IBUIStoryboardRelationshipSegue: ['childControllerCreationSelectorName'],
		IBCocoaTouchStoryboardShowSegue: ['destinationControllerCreationSelectorName', 'ibInspectedTriggerMode',
			'ibInspectedPreviewInheritanceMode', 'ibInspectedCommitInheritanceMode', 'preview.identifier', 'commit.identifier', 'commit.passthroughViews.@count'],
	});
	expect(values[child].childControllerCreationSelectorName).toBe('makeHome:');
	expect(values[action]).toMatchObject({ destinationControllerCreationSelectorName: 'makeDetail:sender:segueIdentifier:', ibInspectedTriggerMode: 1,
		ibInspectedPreviewInheritanceMode: 2, ibInspectedCommitInheritanceMode: 0, 'preview.identifier': 'Open Detail',
		'commit.identifier': 'Open Detail', 'commit.passthroughViews.@count': 2 });
	const el = saved.connections.get(unwind).el;
	expect(attr(el, 'unwindAction')).toBe('backToHome:');
	expect(attr(el, 'customClass')).toBe('GoBack');
	expect(attr(el, 'customModule')).toBe('Demo');
	expect(attr(el, 'destination')).toBe('Ext-00-abc');
}, 30000);

test.skipIf(!hasIbtool)('legacy iPad segues keep split choices and passthrough views when Xcode reads the saved file again', async () => {
	const popover = `<segue destination="Det-a1-vc2" kind="popover" identifier="info" popoverAnchorView="Btn-01-xyz" id="${manual}"/>`;
	const push = '<segue destination="Hom-e1-vc1" kind="push" identifier="legacy" id="Psh-01-xyz"/>';
	let doc = openDocument(source.replace('iOS.CocoaTouch"', 'iOS.CocoaTouch.iPad"').replace(' useTraitCollections="YES"', '')
		.replace('kind="show"', 'kind="replace"').replace('id="Out-01-zab"/>', 'id="Out-01-zab"/>' + popover)
		.replace('</tableViewController>', '<connections>' + push + '</connections></tableViewController>'));
	doc = edit(doc, action, 'splitViewControllerTargetIndex', '1');
	doc = edit(doc, 'Psh-01-xyz', 'splitViewControllerTargetIndex', '0');
	doc = edit(doc, manual, 'addPassthrough', 'Ttl-lb-001');
	const { values } = await reopen('Legacy', doc, {
		IBCocoaTouchStoryboardReplaceSegue: ['splitViewControllerTargetIndex'],
		IBCocoaTouchStoryboardPushSegue: ['splitViewControllerTargetIndex'],
		IBCocoaTouchStoryboardPopoverSegue: ['passthroughViews.@count'],
	});
	expect(values[action].splitViewControllerTargetIndex).toBe(1);
	expect(values['Psh-01-xyz'].splitViewControllerTargetIndex).toBe(0);
	expect(values[manual]['passthroughViews.@count']).toBe(1);
}, 30000);
