import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, addScene, kindsFor } from '../lib/structure.js';
import { applyEdits, attr } from '../lib/xml.js';

const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const nav = 'Nvi-01-wxy';
const edit = (text: string, key: string, value: unknown, id = nav) => {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, value));
};
const field = (text: string, key: string) => inspect(openDocument(text), nav)!.sections.flatMap(s => s.fields).find(f => f.id === key);

test('the back button title belongs to the navigation item and is independent of both side items', () => {
	let text = story;
	for (let i = 0; i < 2; i++) text = applyEdits(text, addObject(openDocument(text), nav, 'barButtonItem').edits);
	expect(edit(text, 'backButtonTitle', '')).toBe(text);
	text = edit(text, 'backButtonTitle', 'Back & Up');
	expect(text).not.toContain('backButtonTitle=');
	expect(text).toContain('title="Back &amp; Up"');
	expect(field(text, 'title')?.value).toBe('Home');
	expect(field(text, 'backButtonTitle')?.value).toBe('Back & Up');
	const doc = openDocument(text);
	const item = doc.objects.get(nav);
	expect(item.children.map(child => attr(child.el, 'key')).sort()).toEqual(['backBarButtonItem', 'leftBarButtonItem', 'rightBarButtonItem']);
	const back = item.children.find(child => attr(child.el, 'key') === 'backBarButtonItem');
	expect(back.tag).toBe('barButtonItem');
	expect(doc.objects.get(back.id)).toBe(back);
	expect(edit(text, 'backButtonTitle', 'Previous')).toEqual(text.replace('Back &amp; Up', 'Previous'));
	expect(edit(text, 'backButtonTitle', 'Back & Up')).toEqual(text);
});

test('the back button title preserves existing connections and rejects aliases or ambiguous keys', () => {
	const child = '<barButtonItem key="backBarButtonItem" title="Close" id="Bck-01-abc"><connections><action selector="go:" destination="Fr2-st-rsp" id="Act-02-xyz"/></connections></barButtonItem>';
	const wrap = (xml: string) => story.replace('title="Home" id="Nvi-01-wxy"/>', `title="Home" id="Nvi-01-wxy">${xml}</navigationItem>`);
	const text = wrap(child);
	expect(edit(text, 'backButtonTitle', 'Return')).toBe(text.replace('title="Close"', 'title="Return"'));
	for (const invalid of [
		wrap(child + child.replace('Bck-01-abc', 'Bck-02-abc')),
		wrap(child.replace('Bck-01-abc', 'Ttl-lb-001')),
		wrap('<view key="backBarButtonItem" id="Bck-01-abc"/>'),
		wrap('<barButtonItem key="backBarButtonItem" ref="Nvi-02-bcd"/>'),
		wrap('<barButtonItem key="backBarButtonItem" id="Bck-01-abc"><string key="title" ref="Nvi-02-bcd"/></barButtonItem>'),
		story.replace('title="Home" id="Nvi-01-wxy"', 'backBarButtonItem="Nvi-02-bcd" title="Home" id="Nvi-01-wxy"'),
	]) expect(() => edit(invalid, 'backButtonTitle', 'Other')).toThrow();
});

test('presentation and transition defaults match omitted Interface Builder attributes', () => {
	const id = 'Hom-e1-vc1';
	expect(edit(story, 'modalPresentationStyle', 'automatic', id)).toBe(story);
	expect(edit(story, 'modalTransitionStyle', 'coverVertical', id)).toBe(story);
	expect(edit(story, 'largeTitleDisplayMode', 'automatic')).toBe(story);
	expect(edit(story, 'modalPresentationStyle', 'custom', id)).toContain('modalPresentationStyle="custom"');
	expect(() => edit(story, 'modalPresentationStyle', 'none', id)).toThrow();
	expect(edit(story, 'style', 'navigator')).toBe(story);
	expect(edit(story, 'style', 'browser')).toContain('style="browser"');
	expect(() => edit(story, 'style', 'compact')).toThrow();
});

test('navigation titles keep per-appearance fonts, shadow offsets and colors separate', () => {
	const id = 'Nbr-01-xyz';
	const font = { kind: 'system', size: 19, weight: 'semibold' };
	const tint = { kind: 'system', name: 'systemPurpleColor' };
	const change = (text: string, key: string, value: unknown) => edit(text, key, value, id);
	const current = (text: string, key: string) => inspect(openDocument(text), id)!.sections.flatMap(s => s.fields).find(f => f.id === key)?.value;
	let text = change(story, 'compactScrollEdgeAppearanceLargeTitleShadowY', 3);
	text = change(text, 'compactScrollEdgeAppearanceLargeTitleFont', font);
	text = change(text, 'compactScrollEdgeAppearanceLargeTitleShadowX', -2);
	text = change(text, 'compactScrollEdgeAppearanceLargeTitleShadowColor', tint);
	text = change(text, 'compactScrollEdgeAppearanceTitleColor', tint);
	text = change(text, 'titleFont', font);
	text = change(text, 'titleFontWeight', 'bold');
	expect(text.match(/<navigationBarAppearance key="compactScrollEdgeAppearance"/g)).toHaveLength(1);
	expect(text.match(/<textAttributes key="largeTitleTextAttributes"/g)).toHaveLength(1);
	expect(text).toContain('<offsetWrapper key="textShadowOffset" horizontal="-2" vertical="3"/>');
	expect(current(text, 'compactScrollEdgeAppearanceLargeTitleFont')).toEqual(font);
	expect(current(text, 'titleFont')).toEqual({ kind: 'boldSystem', size: 19 });
	expect(current(text, 'largeTitleShadowY')).toBe(0);
	expect(current(text, 'compactScrollEdgeAppearanceLargeTitleShadowColor')).toEqual(tint);
	expect(current(text, 'compactScrollEdgeAppearanceTitleColor')).toEqual(tint);
	expect(change(text, 'compactScrollEdgeAppearanceLargeTitleFont', font)).toBe(text);
	const unknown = text.replace('<textAttributes key="titleTextAttributes"', '<textAttributes ref="other" key="titleTextAttributes"');
	expect(() => change(unknown, 'compactScrollEdgeAppearanceTitleColor', tint)).toThrow();
});

test('back indicator edits never leave a transition mask unpaired or discard an unknown image reference', () => {
	const id = 'Nbr-01-xyz';
	const change = (text: string, key: string, value: string) => edit(text, key, value, id);
	let text = change(story, 'backIndicatorImage', 'Back');
	expect(text).toContain('backIndicatorImage="Back"');
	expect(text).toContain('backIndicatorTransitionMaskImage="Back"');
	text = change(text, 'backIndicatorTransitionMaskImage', 'Mask');
	expect(text).toContain('backIndicatorTransitionMaskImage="Mask"');
	expect(() => change(text, 'backIndicatorTransitionMaskImage', '')).toThrow();
	expect(change(text, 'backIndicatorImage', '')).toBe(story);
	const existing = story.replace('<resources>', '<resources><image name="chevron.left" catalog="system" width="14" height="22"/>');
	text = change(existing, 'backIndicatorImageSystemName', 'chevron.left');
	expect(text).toContain('<imageReference key="backIndicatorImage" image="chevron.left" catalog="system"/>');
	expect(text).toContain('<imageReference key="backIndicatorTransitionMaskImage" image="chevron.left" catalog="system"/>');
	expect(() => change(text.replace('key="backIndicatorTransitionMaskImage"', 'key="backIndicatorTransitionMaskImage" extra="keep"'), 'backIndicatorImage', '')).toThrow();
	expect(change(text, 'backIndicatorImage', '')).toBe(existing);
});

test('a controller can own a single navigation item without adding it to its view hierarchy', () => {
	for (const tag of ['viewController', 'tableViewController', 'collectionViewController']) {
		const scene = addScene(openDocument(story), tag);
		const source = applyEdits(story, scene.edits);
		const doc = openDocument(source);
		expect(kindsFor(doc, scene.id)).toContain('navigationItem');
		const added = addObject(doc, scene.id, 'navigationItem');
		const text = applyEdits(source, added.edits);
		const next = openDocument(text);
		const item = next.objects.get(added.id);
		expect(item.parent.id).toBe(scene.id);
		expect(attr(item.el, 'key')).toBe('navigationItem');
		expect(kindsFor(next, scene.id)).not.toContain('navigationItem');
		expect(() => addObject(next, scene.id, 'navigationItem')).toThrow();
	}
	const doc = openDocument(story);
	expect(kindsFor(doc, 'Hom-e1-vc1')).not.toContain('navigationItem');
	expect(kindsFor(doc, 'Nv1-aB-c2d')).not.toContain('navigationItem');
	expect(kindsFor(doc, 'Hvw-01-abc')).not.toContain('navigationItem');
});
