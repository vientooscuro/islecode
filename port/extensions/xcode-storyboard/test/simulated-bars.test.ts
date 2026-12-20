import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { simulatedBars } from '../lib/simulated-bars.js';
import { applyEdits } from '../lib/xml.js';

const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const home = 'Hom-e1-vc1';
const edit = (text: string, key: string, value: unknown, id = home) => {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, value));
};
const value = (text: string, key: string, id = home) => inspect(openDocument(text), id)!.sections.flatMap(s => s.fields).find(f => f.id === key)?.value;

test('simulated bars distinguish inferred, explicit none and actual previews without changing real views', () => {
	let text = story;
	const props = ['simulatedStatusBar', 'simulatedTopBar', 'simulatedBottomBar'];
	for (const field of props) {
		expect(value(text, field)).toBe('inferred');
		text = edit(text, field, 'none');
		expect(value(text, field)).toBe('none');
	}
	expect(text.match(/<nil key="simulated\w+BarMetrics"\/>/g)).toHaveLength(3);
	expect(() => edit(text, 'simulatedTopBarStyle', 'black')).toThrow();
	text = edit(text, 'simulatedStatusBar', 'lightContent');
	text = edit(text, 'simulatedTopBar', 'navigationBar');
	text = edit(text, 'simulatedBottomBar', 'toolbar');
	text = edit(text, 'simulatedTopBarStyle', 'black');
	text = edit(text, 'simulatedTopBarTranslucent', false);
	text = edit(text, 'simulatedTopBarPrompted', false);
	text = edit(text, 'simulatedBottomBarStyle', 'black');
	text = edit(text, 'simulatedBottomBar', 'tabBar');
	expect(text).toContain('<simulatedNavigationBarMetrics key="simulatedTopBarMetrics"');
	expect(text).toContain('<simulatedTabBarMetrics key="simulatedBottomBarMetrics"');
	expect(value(text, 'simulatedTopBarTranslucent')).toBe(false);
	expect(value(text, 'simulatedTopBarPrompted')).toBe(false);
	expect(value(text, 'simulatedBottomBarStyle')).toBe('black');
	expect(value(text, 'simulatedStatusBar')).toBe('lightContent');
	expect(simulatedBars(openDocument(text).objects.get(home).el)).toEqual({
		status: { mode: 'lightContent' }, top: { mode: 'navigationBar', style: 'black', translucent: false, prompted: false },
		bottom: { mode: 'tabBar', style: 'black', translucent: true },
	});
	expect(edit(text, 'simulatedBottomBar', 'tabBar')).toBe(text);
	for (const field of props) text = edit(text, field, 'inferred');
	expect(text).toBe(story);
});

test('a simulated bar never targets another object or drops unrecognized metadata', () => {
	const wrap = (body: string) => story.replace('</viewController>', body + '</viewController>');
	const node = '<simulatedStatusBarMetrics key="simulatedStatusBarMetrics" future="keep"/>';
	const original = wrap(node);
	expect(value(original, 'simulatedStatusBar')).toBe('default');
	expect(edit(original, 'simulatedStatusBar', 'darkContent')).toContain('future="keep"');
	expect(() => edit(original, 'simulatedStatusBar', 'inferred')).toThrow();
	for (const invalid of [node + node, '<object key="simulatedStatusBarMetrics"/>', '<nil key="simulatedStatusBarMetrics" ref="other"/>']) {
		expect(() => edit(wrap(invalid), 'simulatedStatusBar', 'lightContent')).toThrow();
	}
	expect(() => edit(story, 'simulatedTopBar', 'searchBar')).toThrow();
	expect(() => edit(story, 'simulatedBottomBar', 'navigationBar')).toThrow();
	expect(() => edit(story, 'simulatedStatusBar', 'none', 'Ttl-lb-001')).toThrow();
});

test('a screen edge gesture stores a typed rectangle edge mask on its own recognizer', () => {
	const source = story.replace('</objects>', '<screenEdgePanGestureRecognizer id="Pan-01-abc"/></objects>');
	const id = 'Pan-01-abc';
	const text = edit(edit(source, 'edgeLeft', true, id), 'edgeRight', true, id);
	expect(text).toContain('<rectEdge key="edges" left="YES" right="YES"/>');
	expect(value(text, 'edgeLeft', id)).toBe(true);
	expect(value(text, 'edgeTop', id)).toBe(false);
	expect(value(edit(text, 'edgeRight', false, id), 'edgeLeft', id)).toBe(true);
	expect(() => edit(text.replace('<rectEdge ', '<rectEdge ref="other" '), 'edgeTop', true, id)).toThrow();
});
