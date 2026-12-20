import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { brokenConnections, openDocument } from '../lib/model.js';
import { parsePlist } from '../lib/plistread.js';
import { setField } from '../lib/props.js';
import { addObject } from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';
import { applyEdits, attr } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

// Ask IB for its interpreted values as well as its XML. A successful compile can drop unknown options.
const query = work.write('Gestures.plist', `<plist version="1.0"><dict>
	<key>IBUIGestureRecognizer</key><array><string>requiresExclusiveTouchType</string><string>allowedPressTypes</string></array>
	<key>IBUITapGestureRecognizer</key><array><string>ibInspectedButtonMaskRequired</string><string>numberOfTapsRequired</string></array>
	<key>IBUIPanGestureRecognizer</key><array><string>allowedScrollTypesMask</string></array>
	<key>IBUIScreenEdgePanGestureRecognizer</key><array><string>edges</string></array>
	<key>IBUIRotationGestureRecognizer</key><array><string>rotationInDegrees</string><string>rotation</string></array>
	<key>IBUILongPressGestureRecognizer</key><array><string>numberOfTouchesRequired</string></array>
</dict></plist>`);

function fixture(text: string) {
	const root = [...openDocument(text).objects.values()].find(entry => entry.tag === 'view').id;
	function add(tag: string, values: Record<string, unknown>) {
		const { id, edits } = addObject(openDocument(text), root, tag);
		text = applyEdits(text, edits);
		for (const [key, value] of Object.entries(values)) {
			const doc = openDocument(text);
			text = applyEdits(text, setField(doc, doc.objects.get(id), key, value));
		}
		return id;
	}
	async function reopen(ext: 'storyboard' | 'xib') {
		const file = work.write('Recognizers.' + ext, text);
		const written = join(work.dir, 'Saved.' + ext);
		const compiled = join(work.dir, ext === 'storyboard' ? 'Gestures.storyboardc' : 'Gestures.nib');
		const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--export', query, '--write', written, '--compile', compiled, file]);
		expect(result.code, result.stdout + result.stderr).toBe(0);
		expect(existsSync(compiled)).toBeTrue();
		expect(readReport(result.stdout)).toEqual({ issues: [] });
		const doc = openDocument(readFileSync(written, 'utf8'));
		expect(brokenConnections(doc)).toEqual([]);
		const fields = (id: string) => Object.fromEntries(inspect(doc, id).sections.flatMap((s: any) => s.fields.map((f: any) => [f.id, f.value])));
		return { doc, fields, values: parsePlist(result.stdout)['com.apple.ibtool.document.export'] };
	}
	return { add, reopen };
}

test.skipIf(!hasIbtool)('ibtool reads iOS gesture masks, angular units, zero touches and a custom recognizer', async () => {
	const { add, reopen } = fixture(newStoryboard());
	const tap = add('tapGestureRecognizer', { secondaryButton: true, numberOfTapsRequired: 0, requiresExclusiveTouchType: false });
	const pan = add('panGestureRecognizer', { continuousScroll: true, minimumNumberOfTouches: 2, maximumNumberOfTouches: 4 });
	const edge = add('screenEdgePanGestureRecognizer', { edgeRight: true, discreteScroll: true });
	const rotation = add('rotationGestureRecognizer', { rotation: 90 });
	const long = add('pongPressGestureRecognizer', { numberOfTouchesRequired: 0 });
	const custom = add('gestureRecognizer', { customClass: 'DrawingGestureRecognizer', requiresExclusiveTouchType: false });
	const { doc, fields, values } = await reopen('storyboard');
	expect(values[tap]).toMatchObject({ ibInspectedButtonMaskRequired: 3, numberOfTapsRequired: 0, requiresExclusiveTouchType: false });
	expect(values[pan].allowedScrollTypesMask).toBe(2);
	expect(values[edge]).toMatchObject({ allowedScrollTypesMask: 1, edges: 8 });
	expect(values[rotation]).toMatchObject({ rotation: Math.PI / 2, rotationInDegrees: 90 });
	expect(values[long].numberOfTouchesRequired).toBe(0);
	expect(fields(tap)).toMatchObject({ primaryButton: true, secondaryButton: true, requiresExclusiveTouchType: false });
	expect(fields(pan)).toMatchObject({ discreteScroll: false, continuousScroll: true, maximumNumberOfTouches: 4, minimumNumberOfTouches: 2 });
	expect(fields(edge)).toMatchObject({ discreteScroll: true, continuousScroll: false, edgeRight: true });
	expect(fields(rotation).rotation).toBe(90);
	expect(doc.objects.get(long).tag).toBe('pongPressGestureRecognizer');
	expect(attr(doc.objects.get(custom).el, 'customClass')).toBe('DrawingGestureRecognizer');
}, 30000);

test.skipIf(!hasIbtool)('ibtool reads only the selected remote buttons on tvOS tap and long press in a XIB', async () => {
	const { add, reopen } = fixture(newXib()
		.replace('com.apple.InterfaceBuilder3.CocoaTouch.XIB', 'com.apple.InterfaceBuilder.AppleTV.XIB')
		.replace('iOS.CocoaTouch', 'AppleTV').replace('identifier="iOS"', 'identifier="tvOS"').replace(/<device [^>]+\/>/, ''));
	const tap = add('tapGestureRecognizer', { pressUp: true, pressLeft: true, pressSelect: true, pressPlayPause: true });
	const long = add('pongPressGestureRecognizer', { pressDown: true, pressRight: true, pressMenu: true });
	const { fields, values } = await reopen('xib');
	expect(values[tap].allowedPressTypes).toBe(1 + 4 + 16 + 64);
	expect(values[long].allowedPressTypes).toBe(2 + 8 + 32);
	expect(fields(tap)).toMatchObject({ pressUp: true, pressSelect: true, pressLeft: true, pressPlayPause: true, pressMenu: false });
	expect(fields(long)).toMatchObject({ pressDown: true, pressRight: true, pressMenu: true, pressPlayPause: false });
}, 30000);
