import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDocument } from '../lib/model.js';
import { applyEdits, attr, child } from '../lib/xml.js';
import { actionEvents, connectionFields, popoverAnchor, setConnection } from '../lib/connection-fields.js';

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const source = fixture('Main.storyboard');
const main = openDocument(source);
const segue = 'Sg1-01-jkl';
const action = 'Act-01-ghi';
const outlet = 'Out-01-zab';
const collection = 'Oc1-01-cde';
const field = (doc: any, id: string, key: string) => connectionFields(doc, id).find((f: any) => f.id === key);
const element = (doc: any, id = segue) => doc.connections.get(id).el;
const change = (doc: any, id: string, key: string, value: any) => openDocument(applyEdits(doc.text, setConnection(doc, id, key, value)));

test('segue fields expose named controllers and edit only the selected connection', () => {
	const dest = field(main, segue, 'destination');
	expect(dest.type).toBe('enum');
	expect(dest.value).toBe('Det-a1-vc2');
	expect(dest.choices.some((c: any) => c.value === 'Nv1-aB-c2d' && c.label.includes('Navigation Controller'))).toBe(true);
	expect(dest.values).not.toContain('Btn-01-xyz');
	expect(dest.values).not.toContain('Hom-e1-vc1');
	expect(setConnection(main, segue, 'destination', dest.value)).toEqual([]);
	expect(change(main, segue, 'identifier', 'Open & "View"').text).toBe(source.replace('identifier="showDetail"', 'identifier="Open &amp; &quot;View&quot;"'));
	expect(change(main, segue, 'destination', 'Nv1-aB-c2d').text).toBe(source.replace('destination="Det-a1-vc2"', 'destination="Nv1-aB-c2d"'));
	expect(attr(element(change(main, segue, 'identifier', '')), 'identifier')).toBeUndefined();
});

test('presentation options round-trip and switching back keeps unrelated class and animation metadata', () => {
	let doc = change(main, segue, 'kind', 'presentation');
	expect(field(doc, segue, 'animates').value).toBe(true);
	expect(field(doc, segue, 'modalPresentationStyle').value).toBe('');
	doc = change(doc, segue, 'modalPresentationStyle', 'formSheet');
	doc = change(doc, segue, 'modalTransitionStyle', 'flipHorizontal');
	doc = change(doc, segue, 'animates', false);
	doc = change(doc, segue, 'customClass', 'SlideSegue');
	doc = change(doc, segue, 'customModule', 'Views');
	expect(attr(element(doc), 'animates')).toBe('NO');
	expect(attr(element(doc), 'modalPresentationStyle')).toBe('formSheet');
	expect(attr(element(doc), 'modalTransitionStyle')).toBe('flipHorizontal');
	expect(() => setConnection(doc, segue, 'modalTransitionStyle', 'partialCurl')).toThrow();
	doc = change(doc, segue, 'kind', 'custom');
	expect(attr(element(doc), 'modalPresentationStyle')).toBeUndefined();
	expect(attr(element(doc), 'modalTransitionStyle')).toBeUndefined();
	expect(field(doc, segue, 'animates').value).toBe(false);
	expect(field(doc, segue, 'customModule').value).toBe('Views');
	expect(() => setConnection(doc, segue, 'customClass', '')).toThrow();
	doc = change(doc, segue, 'kind', 'showDetail');
	doc = change(doc, segue, 'customClass', '');
	expect(attr(element(doc), 'customModule')).toBeUndefined();
	expect(attr(element(change(doc, segue, 'animates', true)), 'animates')).toBeUndefined();
});

test('popovers use the source view and allow moving between a view and a bar button only in the same scene', () => {
	const text = source.replace('id="Nvi-01-wxy"/>', 'id="Nvi-01-wxy"><barButtonItem key="rightBarButtonItem" title="Info" id="Bar-01-abc"/></navigationItem>');
	let doc = openDocument(text);
	expect(popoverAnchor(doc.objects.get('Hom-e1-vc1'))).toEqual(['popoverAnchorView', 'Hvw-01-abc']);
	expect(popoverAnchor(doc.objects.get('Bar-01-abc'))).toEqual(['popoverAnchorBarButtonItem', 'Bar-01-abc']);
	expect(popoverAnchor(doc.objects.get('Saf-01-vwx'))).toBeUndefined();
	doc = change(doc, segue, 'kind', 'popoverPresentation');
	expect(attr(element(doc), 'popoverAnchorView')).toBe('Btn-01-xyz');
	expect(field(doc, segue, 'arrowLeft').value).toBe(true);
	expect(field(doc, segue, 'popoverAnchor').values).toContain('Bar-01-abc');
	expect(() => setConnection(doc, segue, 'popoverAnchor', 'Det-a1-vc2')).toThrow();
	doc = change(doc, segue, 'arrowLeft', false);
	doc = change(doc, segue, 'popoverAnchor', 'Bar-01-abc');
	expect(attr(element(doc), 'popoverAnchorView')).toBeUndefined();
	expect(attr(element(doc), 'popoverAnchorBarButtonItem')).toBe('Bar-01-abc');
	expect(field(doc, segue, 'arrowLeft').value).toBe(false);
	expect(field(doc, segue, 'arrowUp').value).toBe(true);
	doc = change(doc, segue, 'popoverAnchor', 'Ttl-lb-001');
	expect(attr(element(doc), 'popoverAnchorBarButtonItem')).toBeUndefined();
	doc = change(doc, segue, 'kind', 'show');
	expect(attr(element(doc), 'popoverAnchorView')).toBeUndefined();
	expect(child(element(doc), 'popoverArrowDirection')).toBeUndefined();
	expect(attr(element(doc), 'identifier')).toBe('showDetail');
});

test('relationship targets can change while their roles and unwind destinations stay locked', () => {
	const relation = 'Rl1-aa-bbb';
	expect(connectionFields(main, relation).map((f: any) => f.id)).toEqual(['identifier', 'destination', 'destinationCreationSelector']);
	expect(field(main, relation, 'destination').values).toEqual(['Hom-e1-vc1', 'Det-a1-vc2']);
	const replaced = change(main, relation, 'destination', 'Det-a1-vc2');
	expect(attr(element(replaced, relation), 'relationship')).toBe('rootViewController');
	expect(replaced.connections.get(relation).destination).toBe('Det-a1-vc2');
	expect(() => setConnection(main, relation, 'relationship', 'viewControllers')).toThrow();
	expect(attr(element(change(main, relation, 'identifier', 'root'), relation), 'relationship')).toBe('rootViewController');
	const doc = openDocument(source.replace('kind="show"', 'kind="unwind" unwindAction="finish:"'));
	expect(connectionFields(doc, segue).map((f: any) => f.id)).toEqual(['identifier', 'animates']);
	expect(() => setConnection(doc, segue, 'kind', 'show')).toThrow();
	expect(attr(element(change(doc, segue, 'animates', false)), 'unwindAction')).toBe('finish:');
});

test('action selectors and events are validated, with no event for a bar item or a gesture recognizer', () => {
	expect(actionEvents({ tag: 'switch' })[0]).toBe('valueChanged');
	expect(actionEvents({ tag: 'clLocationButton' })[0]).toBe('touchUpInside');
	expect(actionEvents({ tag: 'pasteControl' })[0]).toBe('touchUpInside');
	expect(actionEvents({ tag: 'textField' })[0]).toBe('editingChanged');
	expect(actionEvents({ tag: 'barButtonItem' })).toEqual([]);
	expect(actionEvents({ tag: 'tapGestureRecognizer' })).toEqual([]);
	expect(field(main, action, 'eventType').values).toContain('primaryActionTriggered');
	expect(field(main, action, 'destination').values).toContain('Fr2-st-rsp');
	let doc = change(main, action, 'selector', 'go:withEvent:');
	doc = change(doc, action, 'eventType', 'touchDown');
	doc = change(doc, action, 'destination', 'Fr2-st-rsp');
	expect(doc.connections.get(action)).toMatchObject({ selector: 'go:withEvent:', eventType: 'touchDown', destination: 'Fr2-st-rsp' });
	expect(() => setConnection(doc, action, 'destination', 'Det-a1-vc2')).toThrow();
	expect(() => setConnection(doc, action, 'selector', 'invalid:selector')).toThrow();
	expect(() => setConnection(doc, action, 'eventType', 'allEvents')).toThrow();
});

test('a bar button action has no event and an ambiguous object or connection id cannot be a target', () => {
	const bar = '<barButtonItem id="Bar-01-abc"><connections><action selector="first:" destination="Hom-e1-vc1" id="Bar-ac-def"/></connections></barButtonItem>';
	const text = source.replace('id="Nvi-01-wxy"/>', 'id="Nvi-01-wxy">' + bar + '</navigationItem>');
	const doc = openDocument(text);
	expect(field(doc, 'Bar-ac-def', 'eventType')).toBeUndefined();
	expect(() => setConnection(doc, 'Bar-ac-def', 'eventType', 'touchDown')).toThrow();
	const duplicate = openDocument(text.replace('id="Bar-ac-def"', 'id="Act-01-ghi"'));
	expect(connectionFields(duplicate, action)).toEqual([]);
	expect(() => setConnection(duplicate, action, 'selector', 'other:')).toThrow();
	const target = openDocument(text.replace('id="Bar-01-abc"', 'id="Ttl-lb-001"'));
	expect(field(target, outlet, 'destination').values).not.toContain('Ttl-lb-001');
});

test('a manual module change clears automatic target inference and returns to the default modal styles', () => {
	let doc = openDocument(source.replace('kind="show"', 'kind="presentation" customClass="Slide" customModule="Demo" customModuleProvider="target"'));
	doc = change(doc, segue, 'customModule', 'Other');
	expect(attr(element(doc), 'customModule')).toBe('Other');
	expect(attr(element(doc), 'customModuleProvider')).toBeUndefined();
	doc = change(doc, segue, 'modalPresentationStyle', 'fullScreen');
	doc = change(doc, segue, 'modalTransitionStyle', 'partialCurl');
	expect(() => setConnection(doc, segue, 'modalPresentationStyle', 'pageSheet')).toThrow();
	doc = change(doc, segue, 'modalTransitionStyle', '');
	doc = change(doc, segue, 'modalPresentationStyle', '');
	expect(attr(element(doc), 'modalTransitionStyle')).toBeUndefined();
	expect(attr(element(doc), 'modalPresentationStyle')).toBeUndefined();
});

test('outlets accept local constraints, preserve collection metadata and avoid duplicate bindings', () => {
	const values = field(main, outlet, 'destination').values;
	expect(values).toContain('Cn1-01-yza');
	expect(values).not.toContain('Fr2-st-rsp');
	expect(values).not.toContain('Det-a1-vc2');
	const doc = change(change(main, collection, 'property', 'captionLabels'), collection, 'destination', 'Ttl-lb-001');
	expect(doc.connections.get(collection)).toMatchObject({ property: 'captionLabels', collectionClass: 'NSMutableArray', destination: 'Ttl-lb-001' });
	expect(() => setConnection(main, collection, 'destination', 'Lb2-01-stu')).toThrow();
	expect(() => setConnection(main, outlet, 'property', 'rows')).toThrow();
	expect(() => setConnection(main, outlet, 'property', 'bad.name')).toThrow();
	expect(() => setConnection(main, outlet, 'destination', 'missing')).toThrow();
});

test('xib actions use file owner and first responder IDs with no cross-document lookup', () => {
	const text = fixture('Cell.xib').replace('</switch>', '<connections><action selector="changed:" destination="-1" eventType="valueChanged" id="A00-11-222"/></connections></switch>');
	const doc = openDocument(text);
	expect(field(doc, 'A00-11-222', 'destination').values).toContain('-2');
	expect(change(doc, 'A00-11-222', 'destination', '-2').connections.get('A00-11-222').destination).toBe('-2');
});

test('hostile and stale changes never turn an arbitrary field, object or identifier into XML', () => {
	const unusual = openDocument(source.replace('<subviews>', '<subviews><constructor id="Obj-01-xyz"/>'));
	expect(field(unusual, action, 'destination').choices.every((item: any) => typeof item.label === 'string')).toBe(true);
	const launch = openDocument(source.replace('version="3.0"', 'version="3.0" launchScreen="YES"'));
	expect(connectionFields(launch, segue)).toEqual([]);
	expect(() => setConnection(launch, segue, 'identifier', 'test')).toThrow();
	for (const [name, value] of [['kind', 'relationship'], ['kind', 'custom'], ['identifier', 'bad\0name'], ['identifier', { toString: [] }], ['id', 'X'], ['animates', 'NO'], ['customClass', 'A<>'], ['customModule', 'MissingClass'], ['modalPresentationStyle', 'formSheet'], ['__proto__', 'X']]) {
		expect(() => setConnection(main, segue, name, value)).toThrow();
	}
	expect(() => setConnection(main, 'missing', 'property', 'label')).toThrow();
});
