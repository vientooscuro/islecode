import { expect, test } from 'bun:test';
import { inspect } from '../lib/inspect.js';
import { brokenConnections, frameOf, openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { labelOf, uikitName } from '../lib/schema.js';
import { addObject, addTopLevel, deleteObject, kindsFor, topLevelKinds } from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';
import { applyEdits, attr, elements } from '../lib/xml.js';

const xib = (body: string) => '<document type="com.apple.InterfaceBuilder3.CocoaTouch.XIB" targetRuntime="iOS.CocoaTouch" useAutolayout="YES" useSafeAreas="YES">' + body + '</document>';
const empty = xib('<objects/>');
const owner = '<placeholder placeholderIdentifier="IBFilesOwner" customClass="Owner" id="-1"/>';
const responder = '<placeholder placeholderIdentifier="IBFirstResponder" id="-2" customClass="UIResponder"/>';
function add(text: string, kind: string) {
	const { edits, id } = addTopLevel(openDocument(text), kind);
	const doc = openDocument(applyEdits(text, edits));
	const item = doc.objects.get(id);
	expect(doc.topLevel).toContain(item);
	expect(item.tag).toBe(kind);
	return { doc, item, id };
}
function edit(doc: any, id: string, field: string, value: unknown) {
	return openDocument(applyEdits(doc.text, setField(doc, doc.objects.get(id), field, value)));
}

test('the XIB library inserts into missing, self-closing and comment-only objects without relying on a selection', () => {
	for (const collection of ['', '<objects/>', '<objects><!-- empty --><?keep format?></objects>', '<objects>' + owner + responder + '</objects>']) {
		const text = xib(collection + '<resources><image name="Sample" width="24" height="24"/></resources>');
		const kinds = topLevelKinds(openDocument(text));
		for (const kind of ['view', 'window', 'customObject', 'viewController', 'tableViewCell', 'collectionViewCell', 'collectionReusableView']) expect(kinds).toContain(kind);
		expect(kinds).not.toContain('containerView');
		expect(kinds).not.toContain('viewControllerPlaceholder');
		expect(kinds).not.toContain('tapGestureRecognizer');
		const { doc, item } = add(text, 'view');
		expect(doc.text.indexOf('<objects')).toBeLessThan(doc.text.indexOf('<resources>'));
		if (collection.includes('empty')) expect(doc.text).toContain('<!-- empty --><?keep format?>');
		if (collection.includes(owner)) expect(doc.text).toContain(owner + responder);
		expect(frameOf(item.el)).toMatchObject({ x: 0, y: 0, width: 320, height: 120 });
		expect(attr(item.el, 'fixedFrame')).toBeUndefined();
		expect(attr(item.el, 'translatesAutoresizingMaskIntoConstraints')).toBeUndefined();
		expect(kindsFor(doc, item.id)).toContain('button');
	}
});

test('window launch options omit defaults and allow a child but never a nested window', () => {
	const { doc, id, item } = add(empty, 'window');
	expect(labelOf(item.tag)).toBe('Window');
	expect(uikitName(item.tag)).toBe('UIWindow');
	const fields = inspect(doc, id)!.sections.flatMap(section => section.fields);
	expect(fields.find(f => f.id === 'visibleAtLaunch')?.value).toBe(false);
	expect(fields.find(f => f.id === 'resizesToFullScreen')?.value).toBe(true);
	expect(fields.find(f => f.id === 'simulatedTopBar')).toBeUndefined();
	expect(kindsFor(doc, id)).not.toContain('window');
	const changed = edit(edit(doc, id, 'visibleAtLaunch', true), id, 'resizesToFullScreen', false);
	expect(changed.text).toContain('visibleAtLaunch="YES"');
	expect(changed.text).toContain('resizesToFullScreen="NO"');
	expect(edit(edit(changed, id, 'visibleAtLaunch', false), id, 'resizesToFullScreen', true).text).toBe(doc.text);
	expect(() => edit(doc, id, 'visibleAtLaunch', 'YES')).toThrow();
	const child = addObject(changed, id, 'label');
	const result = openDocument(applyEdits(changed.text, child.edits));
	expect(result.objects.get(child.id).parent.id).toBe(id);
	expect(() => edit(result, child.id, 'visibleAtLaunch', true)).toThrow();
});

test('launch flags do not overwrite an unknown window option or create a second value beside a reference', () => {
	const original = add(empty, 'window');
	const doc = openDocument(original.doc.text.replace('<window ', '<window visibleAtLaunch="future" ')
		.replace('</window>', '<reference key="resizesToFullScreen" ref="foreign"/></window>'));
	for (const key of ['visibleAtLaunch', 'resizesToFullScreen']) expect(() => edit(doc, original.id, key, true)).toThrow();
	const text = edit(doc, original.id, 'alpha', 0.5).text;
	expect(text).toContain('visibleAtLaunch="future"');
	expect(text).toContain('<reference key="resizesToFullScreen" ref="foreign"/>');
});

test('the XIB palette enforces platform, launch and archive boundaries at insertion time', () => {
	const tv = empty.replace('com.apple.InterfaceBuilder3.CocoaTouch.XIB', 'com.apple.InterfaceBuilder.AppleTV.XIB').replace('iOS.CocoaTouch', 'AppleTV');
	const allowed = topLevelKinds(openDocument(tv));
	expect(allowed).toContain('window');
	expect(allowed).toContain('textView');
	expect(attr(add(tv, 'textView').item.el, 'editable')).toBe('NO');
	for (const kind of ['switch', 'refreshControl', 'lookAroundViewController']) expect(() => addTopLevel(openDocument(tv), kind)).toThrow();
	for (const text of [newStoryboard(), xib('<objects/><objects/>'), xib('<objects reference="outside"/>'), xib('<reference key="objects" ref="outside"/>'), xib('<scenes/>'),
		empty.replace('iOS.CocoaTouch', 'MacOSX.Cocoa'), empty.replace('com.apple.InterfaceBuilder3.CocoaTouch.XIB', 'vendor.archive')]) {
		expect(topLevelKinds(openDocument(text))).toEqual([]);
		expect(() => addTopLevel(openDocument(text), 'view')).toThrow();
	}
	for (const kind of ['__proto__', 'unknown', 'placeholder', 'viewControllerPlaceholder', 'window"/><customObject']) {
		expect(() => addTopLevel(openDocument(empty), kind)).toThrow();
	}
	const launch = empty.replace(' useAutolayout', ' launchScreen="YES" useAutolayout');
	expect(topLevelKinds(openDocument(launch))).toEqual(['view']);
	expect(topLevelKinds(add(launch, 'view').doc)).toEqual([]);
});

test('tvOS map roots and children disable unsupported interactions and preserve old settings on unrelated edits', () => {
	const tv = empty.replace('com.apple.InterfaceBuilder3.CocoaTouch.XIB', 'com.apple.InterfaceBuilder.AppleTV.XIB').replace('iOS.CocoaTouch', 'AppleTV');
	const { doc, id } = add(tv, 'mapView');
	const { doc: parent, id: view } = add(doc.text, 'view');
	const child = addObject(parent, view, 'mapView');
	const result = openDocument(applyEdits(parent.text, child.edits));
	for (const key of ['rotateEnabled', 'pitchEnabled']) {
		for (const target of [id, child.id]) {
			expect(attr(result.objects.get(target).el, key)).toBe('NO');
			expect(() => edit(result, target, key, true)).toThrow();
		}
	}
	const legacy = openDocument(result.text.replace('rotateEnabled="NO"', 'rotateEnabled="YES"'));
	expect(edit(legacy, id, 'showsCompass', false).text).toContain('rotateEnabled="YES"');
	const ios = add(empty, 'mapView');
	expect(edit(ios.doc, ios.id, 'rotateEnabled', false).text).toContain('rotateEnabled="NO"');
});

test('a XIB custom object edits its class and preserves the owner and foreign records', () => {
	const body = owner + responder + '<vendorRecord id="foreign" extra="keep"/>';
	const { doc, id } = add(xib('<objects>' + body + '</objects>'), 'customObject');
	expect(uikitName('customObject')).toBe('NSObject');
	expect(labelOf('customObject')).toBe('Custom Object');
	const changed = edit(edit(doc, id, 'customClass', 'Adapter'), id, 'customModuleProvider', 'target');
	expect(attr(changed.objects.get(id).el, 'customClass')).toBe('Adapter');
	expect(changed.text).toContain(body);
	expect(() => edit(changed, id, 'alpha', 0.1)).toThrow();
	expect(brokenConnections(changed)).toEqual([]);
});

test('new XIB controllers use owned views and local list outlets without storyboard relationships or prototypes', () => {
	for (const kind of ['viewController', 'tableViewController', 'collectionViewController']) {
		const { doc, id, item } = add(empty, kind);
		expect(doc.text).not.toMatch(/sceneMemberID|storyboardIdentifier|<segue|<prototypes|<cells/);
		const root = item.children.find(child => attr(child.el, 'key') === 'view');
		expect(root.tag).toBe(kind === 'viewController' ? 'view' : kind.replace('Controller', ''));
		if (kind === 'viewController') expect(kindsFor(doc, id)).toContain('label');
		else expect(root.connections.map(c => [c.property, c.destination])).toEqual([['dataSource', id], ['delegate', id]]);
		expect(brokenConnections(doc)).toEqual([]);
	}
});

test('canvas locations are spaced from the rightmost edge without moving existing roots', () => {
	const a = '<view id="a"><rect key="frame" width="400" height="300"/><point key="canvasLocation" x="100" y="35"/></view>';
	const b = '<view id="b"><rect key="frame" width="20" height="40"/><point key="canvasLocation" x="210" y="12"/></view>';
	const { doc, item } = add(xib('<objects>' + a + b + '</objects>'), 'view');
	expect(doc.text).toContain(a + b);
	const point = elements(item.el).find(node => attr(node, 'key') === 'canvasLocation');
	expect(Number(attr(point, 'x'))).toBe(100 + 200 + 72 + 160);
	expect(Number(attr(point, 'y'))).toBe(35);
	expect(add(empty, 'view').doc.text).not.toContain('canvasLocation');
});

test('deleting a top-level XIB controller or custom object detaches known outlets and leaves placeholders intact', () => {
	for (const kind of ['viewController', 'customObject']) {
		const { id, doc } = add(newXib(), kind);
		const old = doc.topLevel.find(o => o.kind === 'view').id;
		const links = '<connections><outlet property="keep" destination="' + old + '" id="out1"/><outlet property="remove" destination="' + id + '" id="out2"/></connections>';
		const text = doc.text.replace(/(<placeholder placeholderIdentifier="IBFilesOwner"[^>]+)\/>/, '$1>' + links + '</placeholder>');
		const result = openDocument(applyEdits(text, deleteObject(openDocument(text), id)));
		expect(result.connections.has('out2')).toBeFalse();
		expect(result.connections.get('out1').destination).toBe(old);
		expect(result.objects.has(id)).toBeFalse();
		expect(brokenConnections(result)).toEqual([]);
		for (const reserved of ['-1', '-2']) expect(() => deleteObject(result, reserved)).toThrow();
	}
});

test('root deletion refuses ambiguous ids and reserved owners even in malformed archives', () => {
	for (const sub of ['<customObject id="bad"/><view id="bad"/>', '<customObject id="bad" placeholderIdentifier="IBFilesOwner"/>',
		'<viewController id="bad"><view id="bad" key="view"/></viewController>',
		'<customObject id="bad"/><vendor ref="bad"/>', '<customObject id="bad" reference="outside"/>',
		'<viewController id="bad"><view id="dup" key="view"/></viewController><customObject id="dup"/>',
		'<view id="bad"/><customObject id="other"><connections><outlet id="bad" property="view" destination="other"/></connections></customObject>']) {
		expect(() => deleteObject(openDocument(xib('<objects>' + sub + '</objects>')), 'bad')).toThrow();
	}
});

test('external XIB placeholders can be added, renamed and removed without changing reserved roles', () => {
	let text = xib('<objects>' + owner + responder + '</objects>');
	const insert = () => {
		const result = addTopLevel(openDocument(text), 'externalObject');
		text = applyEdits(text, result.edits);
		return result.id;
	};
	const one = insert(), two = insert();
	let doc = openDocument(text);
	const value = (id: string) => inspect(doc, id)!.sections.flatMap(s => s.fields).find(f => f.id === 'externalIdentifier')?.value;
	expect(value(one)).toBe('Object');
	expect(value(two)).toBe('Object2');
	expect(value('-1')).toBeUndefined();
	expect(value('-2')).toBeUndefined();
	expect(() => edit(doc, '-1', 'externalIdentifier', 'Temp')).toThrow();
	for (const key of ['', '  ', 'IBFilesOwner', 'IBFirstResponder', 'IBUnwindPlaceholder', 'Object2', 'A\nB']) {
		expect(() => edit(doc, one, 'externalIdentifier', key)).toThrow();
	}
	doc = edit(doc, one, 'externalIdentifier', 'App Model');
	expect(value(one)).toBe('App Model');
	expect(inspect(doc, one)!.name).toContain('App Model');
	const linked = doc.text.replace('id="-1"/>', 'id="-1"><connections><outlet property="model" destination="' + one + '" id="link"/></connections></placeholder>');
	const removed = applyEdits(linked, deleteObject(openDocument(linked), one));
	const result = openDocument(removed);
	expect(result.objects.has(one)).toBeFalse();
	expect(attr(result.objects.get('-1').el, 'placeholderIdentifier')).toBe('IBFilesOwner');
	expect(attr(result.objects.get('-1').el, 'customClass')).toBe('Owner');
	expect(removed).toContain(responder);
	expect(result.connections.has('link')).toBeFalse();
	expect(removed).toContain('placeholderIdentifier="Object2"');
	expect(() => deleteObject(doc, '-1')).toThrow();
	expect(() => deleteObject(doc, '-2')).toThrow();
});
