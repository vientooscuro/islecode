import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addSegue } from '../lib/codeconn';
import { inspect } from '../lib/inspect';
import { validate } from '../messages';
import { connectionFields, setConnection } from '../lib/connection-fields';
import { openDocument } from '../lib/model';
import { addScene, deleteObject, duplicate, embedInNavigation } from '../lib/structure';
import { applyEdits, attr, child, childrenNamed, elements } from '../lib/xml';

const source = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const main = openDocument(source);
const id = 'Sg1-01-jkl';
const creator = 'destinationCreationSelector';
const split = 'splitViewControllerTargetIndex';
const element = (doc, link = id) => doc.connections.get(link).el;
const field = (doc, key, link = id) => connectionFields(doc, link).find(f => f.id === key);
const edit = (doc, key, value, link = id) => openDocument(applyEdits(doc.text, setConnection(doc, link, key, value)));
const nested = (doc, key = 'commit') => childrenNamed(element(doc), 'segue').find(node => attr(node, 'key') === key);

test('creator selectors edit the action and child independently without changing relationship roles', () => {
	const root = 'Rl1-aa-bbb';
	let doc = edit(main, creator, 'makeDetail:sender:segueIdentifier:');
	doc = edit(doc, creator, 'makeHome:', root);
	expect(field(doc, creator).value).toBe('makeDetail:sender:segueIdentifier:');
	expect(field(doc, creator, root).value).toBe('makeHome:');
	expect(attr(element(doc, root), 'relationship')).toBe('rootViewController');
	expect(edit(edit(doc, creator, ''), creator, '', root).text).toBe(source);
	for (const bad of ['makeDetail', 'make:sender:identifier:extra:', 'make::', 'bad:"', '<selector>']) {
		expect(() => edit(doc, creator, bad)).toThrow(/selector/i);
	}
	expect(field(openDocument(source.replace('kind="show"', 'kind="embed"')), creator)).toBeUndefined();
});

test('an unwind action can change selector and class only for a unique Exit in the source scene', () => {
	const exit = '<exit id="Ext-00-abc" userLabel="Exit" sceneMemberID="exit"/>';
	const text = source.replace('destination="Det-a1-vc2" kind="show"', 'destination="Ext-00-abc" kind="unwind" unwindAction="done:"');
	let doc = openDocument(text.replace('<placeholder placeholderIdentifier="IBFirstResponder" id="Fr2', exit + '<placeholder placeholderIdentifier="IBFirstResponder" id="Fr2'));
	expect(field(doc, 'unwindAction').value).toBe('done:');
	doc = edit(edit(edit(doc, 'unwindAction', 'backToHome:'), 'customClass', 'GoBack'), 'customModule', 'Demo');
	expect(attr(element(doc), 'customModule')).toBe('Demo');
	expect(attr(element(doc), 'destination')).toBe('Ext-00-abc');
	expect(attr(element(edit(doc, 'customClass', '')), 'customModule')).toBeUndefined();
	for (const bad of ['', 'cancel', 'back:sender:', 'my name:']) expect(() => edit(doc, 'unwindAction', bad)).toThrow();
	expect(() => edit(doc, 'destination', 'Det-a1-vc2')).toThrow();
	expect(() => edit(openDocument(text.replace('</objects>', exit + '</objects>')), 'unwindAction', 'cancel:')).toThrow();
	expect(() => edit(openDocument(doc.text.replace(exit, exit + exit)), 'unwindAction', 'cancel:')).toThrow();
});

test('new unwind segues share the local Exit, reject ambiguous targets and require one selector argument', () => {
	const options = { type: 'addSegue', from: 'Hom-e1-vc1', kind: 'unwind', unwindAction: 'backToHome:', identifier: 'return' };
	const create = (doc, changes = {}) => openDocument(applyEdits(doc.text, addSegue(doc, { ...options, ...changes })));
	expect(validate(options)).toEqual(options);
	for (const changes of [{ unwindAction: 'done' }, { unwindAction: 'a:b:' }, { to: 'Det-a1-vc2' }, { unwindAction: undefined },
		{ kind: 'show', to: 'Det-a1-vc2' }, { kind: 'custom', to: 'Det-a1-vc2' }, { customClass: 'MySegue' }]) {
		expect(validate({ ...options, ...changes })).toBeUndefined();
		expect(() => create(main, changes)).toThrow();
	}
	const home = main.objects.get(options.from)!;
	expect(inspect(main, options.from)!.connections.unwind).toEqual([]);
	for (const from of ['Btn-01-xyz', 'Ttl-lb-001', 'Fr2-st-rsp']) {
		expect(inspect(main, from)!.connections.unwind).toBeUndefined();
		expect(() => create(main, { from })).toThrow();
	}
	const first = create(main);
	const exit = first.objects.get(home.id)!.scene.objects.find(item => item.tag === 'exit');
	expect(attr(exit.el, 'sceneMemberID')).toBe('exit');
	const second = create(first, { identifier: 'save', unwindAction: 'finish:' });
	const third = create(second, { from: 'Det-a1-vc2', identifier: 'dismiss' });
	expect([...third.objects.values()].filter(item => item.tag === 'exit')).toHaveLength(2);
	expect(third.objects.get(home.id).connections.filter(c => c.segueKind === 'unwind').map(c => c.destination)).toEqual([exit.id, exit.id]);
	expect(inspect(third, options.from)!.connections.unwind).toEqual(['backToHome:', 'finish:']);
	const substring = first.text.slice(exit.el.s, exit.el.e);
	for (const replacement of [substring + substring.replace(exit.id, 'ext-01-xyz'), substring.replace('exit"', 'other"'),
		substring.replace(exit.id, home.id), '<placeholder placeholderIdentifier="IBUnwindPlaceholder" id="ext-01-xyz"/>']) {
		expect(() => create(openDocument(first.text.replace(substring, replacement)), { identifier: 'second' })).toThrow();
	}
	expect(() => create(openDocument(source.replace('<document ', '<document launchScreen="YES" ')))).toThrow();
	expect(() => create(first)).toThrow();
});

test('custom segue creation validates the class and optional module independently from the source identifier', () => {
	const options = { type: 'addSegue', from: 'Hom-e1-vc1', kind: 'custom', to: 'Det-a1-vc2', customClass: 'Slide', customModule: 'Demo' };
	expect(validate(options)).toEqual(options);
	const doc = openDocument(applyEdits(source, addSegue(main, options)));
	const link = doc.objects.get(options.from).connections.find(c => c.segueKind === 'custom');
	expect(field(doc, 'customClass', link.id).value).toBe('Slide');
	expect(field(doc, 'customModule', link.id).value).toBe('Demo');
	for (const changes of [{ customClass: undefined }, { customClass: 'name()' }, { customModule: 'Bad Module' },
		{ kind: 'presentation' }, { to: undefined }, { to: options.from }]) {
		const invalid = { ...options, ...changes };
		if (changes.to !== options.from) expect(validate(invalid)).toBeUndefined();
		expect(() => addSegue(main, invalid)).toThrow();
	}
});

test('legacy split targets use Current only on Push and iPad-only kinds stay gated by the document runtime', () => {
	const make = (kind, ipad = false) => openDocument(source.replace('kind="show"', `kind="${kind}"`)
		.replace('iOS.CocoaTouch"', ipad ? 'iOS.CocoaTouch.iPad"' : 'iOS.CocoaTouch"')
		.replace(' useTraitCollections="YES"', ipad ? '' : ' useTraitCollections="YES"'));
	const pushed = edit(make('push'), split, '0');
	expect(field(pushed, split).values).toEqual(['', '0', '1']);
	expect(attr(element(edit(pushed, split, '')), split)).toBeUndefined();
	expect(attr(element(edit(pushed, 'kind', 'showDetail')), split)).toBeUndefined();
	expect(() => edit(main, split, '0')).toThrow();
	expect(() => edit(make('replace'), split, '1')).toThrow();
	const replace = edit(make('replace', true), split, '1');
	expect(attr(element(replace), split)).toBe('1');
	expect(field(openDocument(replace.text.replace('<document ', '<document useTraitCollections="YES" ')), split)).toBeUndefined();
	for (const bad of ['', '2', 'primary']) expect(() => edit(replace, split, bad)).toThrow();
	expect(field(make('popover'), 'addPassthrough')).toBeUndefined();
	expect(field(make('popover', true), 'addPassthrough').values).toContain('Lb1-01-pqr');
});

test('passthrough views are distinct same-scene references with guarded deletion and lossless removal', () => {
	let doc = edit(main, 'kind', 'popoverPresentation');
	doc = edit(edit(doc, 'addPassthrough', 'Lb1-01-pqr'), 'addPassthrough', 'Ttl-lb-001');
	const list = child(element(doc), 'popoverPassthroughViews');
	expect(elements(list).map(item => [item.name, attr(item, 'reference')])).toEqual([['label', 'Lb1-01-pqr'], ['label', 'Ttl-lb-001']]);
	for (const bad of ['Lb1-01-pqr', 'Saf-01-vwx', 'Hom-e1-vc1', 'Det-a1-vc2', 'Nbr-01-xyz', 'missing']) {
		expect(() => edit(doc, 'addPassthrough', bad)).toThrow();
	}
	expect(() => deleteObject(doc, 'Stk-01-mno')).toThrow(/passthrough/i);
	expect(() => edit(doc, 'kind', 'show')).toThrow(/passthrough/i);
	const copied = openDocument(applyEdits(doc.text, duplicate(doc, 'Btn-01-xyz')));
	const copy = [...copied.objects.values()].find(item => item.tag === 'button' && !doc.objects.has(item.id));
	expect(copy.connections).toEqual([]);
	expect(field(copied, 'passthrough0').value).toBe('Lb1-01-pqr');
	doc = edit(doc, 'passthrough0', '');
	expect(field(doc, 'passthrough0').value).toBe('Ttl-lb-001');
	expect(() => edit(doc, 'passthrough1', '')).toThrow();
	expect(() => deleteObject(doc, 'Stk-01-mno')).not.toThrow();
	const explicit = openDocument(doc.text.replace('reference="Ttl-lb-001"/>', 'reference="Ttl-lb-001"></label>'));
	expect(child(element(edit(explicit, 'passthrough0', '')), 'popoverPassthroughViews')).toBeUndefined();
	const annotated = openDocument(doc.text.replace('<popoverPassthroughViews>', '<popoverPassthroughViews><!-- keep -->'));
	expect(edit(annotated, 'passthrough0', '').text).toContain('<!-- keep -->');
	doc = edit(doc, 'passthrough0', '');
	expect(child(element(doc), 'popoverPassthroughViews')).toBeUndefined();
	expect(attr(element(edit(doc, 'kind', 'show')), 'kind')).toBe('show');
});

test('Peek and Pop creates inherited triggers together, preserving comments and refusing ambiguous archives', () => {
	const text = source.replace('id="Sg1-01-jkl"/>', 'id="Sg1-01-jkl"><!-- keep --></segue>').replaceAll('\n', '\r\n');
	const doc = edit(openDocument(text), 'previewAndCommit', true);
	expect(doc.text).not.toMatch(/(?<!\r)\n/);
	expect(field(doc, 'previewAndCommit').value).toBe(true);
	expect(field(doc, 'commitMode').value).toBe('parent');
	expect(attr(nested(doc), 'inheritsFrom')).toBe('parent');
	expect(attr(nested(doc, 'preview'), 'inheritsFrom')).toBe('commit');
	expect(attr(nested(doc), 'id')).not.toBe(attr(nested(doc, 'preview'), 'id'));
	expect(() => edit(doc, 'commitIdentifier', 'other')).toThrow();
	const disabled = edit(doc, 'previewAndCommit', false);
	expect(disabled.text).toContain('<!-- keep -->');
	expect(childrenNamed(element(disabled), 'segue')).toHaveLength(0);
	expect(field(disabled, 'commitMode')).toBeUndefined();
	for (const bad of [doc.text.replace('key="preview"', 'key="commit"'), doc.text.replace('inheritsFrom="commit"', 'inheritsFrom="unknown"'),
		doc.text.replace(attr(nested(doc), 'id'), 'Btn-01-xyz'), text.replace('<!-- keep -->', '<nil key="commit"/>')]) {
		expect(field(openDocument(bad), 'previewAndCommit')).toBeUndefined();
	}
	expect(field(openDocument(source.replace('iOS.CocoaTouch"', 'tvOS.CocoaTouch"')), 'previewAndCommit')).toBeUndefined();
	const manual = openDocument(source.replace('id="Out-01-zab"/>', 'id="Out-01-zab"/><segue destination="Det-a1-vc2" kind="show" id="Man-01-abc"/>'));
	expect(field(manual, 'destination', 'Man-01-abc')).toBeDefined();
	expect(field(manual, 'previewAndCommit', 'Man-01-abc')).toBeUndefined();
});

test('custom commit fields are independent, protecting child targets and unknown metadata', () => {
	const next = addScene(main, 'viewController');
	let doc = openDocument(applyEdits(main.text, next.edits));
	doc = edit(edit(doc, 'previewAndCommit', true), 'commitMode', 'custom');
	const commitId = attr(nested(doc), 'id');
	doc = edit(edit(doc, 'commitIdentifier', 'Present & Return'), 'commitDestination', next.id);
	doc = edit(edit(doc, 'commitKind', 'presentation'), 'commitModalPresentationStyle', 'fullScreen');
	doc = edit(doc, 'commitModalTransitionStyle', 'partialCurl');
	expect(() => edit(doc, 'commitModalPresentationStyle', 'formSheet')).toThrow();
	expect(attr(nested(doc), 'identifier')).toBe('Present & Return');
	expect(attr(element(doc), 'identifier')).toBe('showDetail');
	expect(attr(element(doc), 'destination')).toBe('Det-a1-vc2');
	expect(() => edit(doc, 'commitDestination', 'Hom-e1-vc1')).toThrow();
	expect(() => edit(doc, 'commitDestinationCreationSelector', 'make:')).toThrow();
	expect(() => edit(doc, 'previewAndCommit', false)).toThrow(/commit/i);
	expect(() => deleteObject(doc, next.id)).toThrow(/commit/i);
	const wrapper = embedInNavigation(doc, next.id);
	const embedded = openDocument(applyEdits(doc.text, wrapper.edits));
	expect(attr(nested(embedded), 'destination')).toBe(wrapper.id);
	doc = edit(doc, 'commitKind', 'popoverPresentation');
	expect(attr(nested(doc), 'modalTransitionStyle')).toBeUndefined();
	doc = edit(edit(doc, 'commitPopoverAnchor', 'Lb2-01-stu'), 'commitAddPassthrough', 'Ttl-lb-001');
	expect(attr(nested(doc), 'id')).toBe(commitId);
	expect(() => deleteObject(doc, 'Lb2-01-stu')).toThrow(/anchor/i);
	expect(() => deleteObject(doc, 'Ttl-lb-001')).toThrow(/passthrough/i);
	expect(() => edit(doc, 'commitKind', 'show')).toThrow(/passthrough/i);
	doc = edit(doc, 'commitPassthrough0', '');
	const unknown = openDocument(doc.text.replace('key="commit"', 'key="commit" future="yes"'));
	expect(edit(unknown, 'commitIdentifier', 'another').text).toContain('future="yes"');
	expect(() => edit(unknown, 'commitMode', 'parent')).toThrow();
	const unsupported = openDocument(doc.text.replace('kind="popoverPresentation"', 'kind="future"'));
	expect(() => edit(unsupported, 'commitMode', 'parent')).toThrow();
	expect(edit(unsupported, 'identifier', 'New').text).toContain('kind="future"');
	doc = edit(doc, 'commitMode', 'parent');
	expect(attr(nested(doc), 'id')).toBe(commitId);
	expect(attr(nested(doc), 'inheritsFrom')).toBe('parent');
	expect(attr(nested(doc), 'identifier')).toBeUndefined();
	expect(field(doc, 'commitKind')).toBeUndefined();
});
