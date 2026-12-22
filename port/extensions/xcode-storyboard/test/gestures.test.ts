import { expect, test } from 'bun:test';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, deleteObject, kindsFor } from '../lib/structure.js';
import { applyEdits } from '../lib/xml.js';

const fixture = (tag: string, kids = '', runtime = 'iOS.CocoaTouch') =>
	'<document targetRuntime="' + runtime + '"><objects><' + tag + ' id="g">\n' + kids + '</' + tag + '></objects></document>';
const tv = (tag: string) => fixture(tag, '', 'AppleTV');
function change(source: string, field: string, value: unknown) {
	const doc = openDocument(source);
	return applyEdits(source, setField(doc, doc.objects.get('g'), field, value));
}
function values(source: string) {
	const sections = inspect(openDocument(source), 'g').sections;
	return Object.fromEntries(sections.flatMap((s: any) => s.fields.map((f: any) => [f.id, f.value])));
}

test('tap starts with the primary pointer button and never leaves an empty mask', () => {
	const tap = fixture('tapGestureRecognizer');
	expect(values(tap)).toMatchObject({ primaryButton: true, secondaryButton: false, requiresExclusiveTouchType: true, enabled: true });
	const both = change(tap, 'secondaryButton', true);
	expect(both).toContain('<eventButtonMask key="buttonMaskRequired" primary="YES" secondary="YES"/>');
	const secondary = change(both, 'primaryButton', false);
	expect(values(secondary)).toMatchObject({ primaryButton: false, secondaryButton: true });
	expect(values(change(tap, 'primaryButton', false))).toMatchObject({ primaryButton: false, secondaryButton: true });
	expect(change(secondary, 'secondaryButton', false)).toBe(tap);
	expect(change(both, 'secondaryButton', false)).toBe(tap);
	expect(() => change(tap, 'secondaryButton', 1)).toThrow();
});

test('both pan types keep scrolling and optional touch bounds independent', () => {
	for (const tag of ['panGestureRecognizer', 'screenEdgePanGestureRecognizer']) {
		const pan = fixture(tag);
		expect(values(pan)).toMatchObject({ continuousScroll: false, discreteScroll: false, defaultMinimumTouches: true, unlimitedTouches: true });
		const wheel = change(pan, 'discreteScroll', true);
		const all = change(wheel, 'continuousScroll', true);
		expect(all).toContain('<scrollTypes key="allowedScrollTypesMask" discrete="YES" continuous="YES"/>');
		expect(values(change(all, 'discreteScroll', false))).toMatchObject({ continuousScroll: true, discreteScroll: false });
		expect(change(wheel, 'discreteScroll', false)).toBe(pan);
		const min = change(pan, 'minimumNumberOfTouches', 3);
		const exact = change(min, 'unlimitedTouches', false);
		expect(values(exact)).toMatchObject({ maximumNumberOfTouches: 3, minimumNumberOfTouches: 3, defaultMinimumTouches: false, unlimitedTouches: false });
		expect(() => change(exact, 'minimumNumberOfTouches', 4)).toThrow(/touch/i);
		expect(() => change(exact, 'maximumNumberOfTouches', 0)).toThrow();
		expect(change(change(exact, 'unlimitedTouches', true), 'defaultMinimumTouches', true)).toBe(pan);
	}
});

test('gesture scalar values use the units and limits stored by Interface Builder', () => {
	for (const tag of ['tapGestureRecognizer', 'swipeGestureRecognizer', 'pongPressGestureRecognizer']) {
		const base = fixture(tag);
		expect(values(change(base, 'numberOfTouchesRequired', 0)).numberOfTouchesRequired).toBe(0);
		expect(() => change(base, 'numberOfTouchesRequired', 1.5)).toThrow();
		expect(() => change(base, 'numberOfTouchesRequired', -1)).toThrow();
		if (tag !== 'swipeGestureRecognizer') expect(values(change(base, 'numberOfTapsRequired', 0)).numberOfTapsRequired).toBe(0);
	}
	expect(values(fixture('swipeGestureRecognizer')).direction).toBe('right');
	expect(values(fixture('pongPressGestureRecognizer'))).toMatchObject({ numberOfTapsRequired: 0, minimumPressDuration: 0.5, allowableMovement: 10 });
	expect(change(fixture('pinchGestureRecognizer'), 'scale', -1.25)).toContain('scale="-1.25"');
	const rotation = change(fixture('rotationGestureRecognizer'), 'rotation', 90);
	expect(inspect(openDocument(rotation), 'g').sections[0].fields[0]).toMatchObject({ label: 'Rotation (Degrees)', value: 90 });
	expect(change(rotation, 'requiresExclusiveTouchType', false)).toContain('requiresExclusiveTouchType="NO"');
});

test('remote press types belong to tvOS tap and long press only', () => {
	for (const tag of ['tapGestureRecognizer', 'pongPressGestureRecognizer']) {
		const base = tv(tag);
		const pressed = change(change(base, 'pressLeft', true), 'pressPlayPause', true);
		expect(pressed).toContain('<pressTypeMask key="allowedPressTypes" leftArrow="YES" playPause="YES"/>');
		expect(change(change(pressed, 'pressLeft', false), 'pressPlayPause', false)).toBe(base);
		expect(() => change(base, 'primaryButton', true)).toThrow();
		expect(() => change(base, 'numberOfTouchesRequired', 3)).toThrow();
		expect(() => change(fixture(tag), 'pressSelect', true)).toThrow();
	}
	for (const tag of ['panGestureRecognizer', 'swipeGestureRecognizer', 'gestureRecognizer']) {
		expect(() => change(tv(tag), 'pressMenu', true)).toThrow();
	}
	expect(() => change(tv('panGestureRecognizer'), 'maximumNumberOfTouches', 2)).toThrow();
	expect(() => change(tv('panGestureRecognizer'), 'discreteScroll', true)).toThrow();
	const legacy = tv('panGestureRecognizer').replace('id="g"', 'id="g" maximumNumberOfTouches="3"');
	expect(values(legacy)).not.toHaveProperty('maximumNumberOfTouches');
	expect(inspect(openDocument(legacy), 'g').sections.some((s: any) => s.name === 'Additional Properties')).toBeFalse();
});

test('external or ambiguous pointer masks cannot redirect edits or lose archived content', () => {
	const mask = '<eventButtonMask key="buttonMaskRequired" secondary="YES"/>';
	for (const kids of [mask + mask, mask.replace('secondary=', 'id="other" secondary='), mask.replace('YES', 'unknown'),
		mask.replace('eventButtonMask', 'reference'), mask.replace('/>', '><!--keep--></eventButtonMask>')]) {
		expect(() => change(fixture('tapGestureRecognizer', kids), 'primaryButton', true)).toThrow();
	}
	const extra = fixture('tapGestureRecognizer', mask).replace('id="g"', 'id="g" buttonMaskRequired="1"');
	expect(() => change(extra, 'secondaryButton', true)).toThrow();
	expect(inspect(openDocument(extra), 'g').sections.some((s: any) => s.name === 'Additional Properties')).toBeFalse();
	const reference = fixture('tapGestureRecognizer', mask).replace('id="g"', 'id="g" ref="other"');
	expect(() => change(reference, 'primaryButton', true)).toThrow();
	const duplicate = fixture('tapGestureRecognizer').replace('</objects>', '<tapGestureRecognizer id="g"/></objects>');
	expect(() => change(duplicate, 'secondaryButton', true)).toThrow();
});

test('a custom recognizer is attached to a view and can be assigned a class in Identity', () => {
	// Objects are deleted only from a document Interface Builder calls a XIB.
	const source = fixture('view').replace('<document ', '<document type="com.apple.InterfaceBuilder3.CocoaTouch.XIB" ');
	const item = addObject(openDocument(source), 'g', 'gestureRecognizer');
	let text = applyEdits(source, item.edits);
	const added = openDocument(text);
	expect(inspect(added, item.id)).toMatchObject({ cls: 'UIGestureRecognizer', kind: 'object', connections: { action: true } });
	expect(added.objects.get('g').connections[0]).toMatchObject({ destination: item.id, property: 'gestureRecognizers' });
	text = applyEdits(text, setField(added, added.objects.get(item.id), 'customClass', 'DrawingGestureRecognizer'));
	expect(text).toContain('customClass="DrawingGestureRecognizer"');
	expect(applyEdits(text, deleteObject(openDocument(text), item.id))).not.toContain(item.id);
	const available = kindsFor(openDocument(tv('view')), 'g');
	expect(available).toContain('gestureRecognizer');
	for (const tag of ['pinchGestureRecognizer', 'screenEdgePanGestureRecognizer', 'rotationGestureRecognizer']) {
		expect(available).not.toContain(tag);
	}
});
