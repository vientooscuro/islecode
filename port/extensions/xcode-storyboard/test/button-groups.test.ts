import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, deleteObject, kindsFor, reorder } from '../lib/structure.js';
import { applyEdits, attr } from '../lib/xml.js';

const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const nav = 'Nvi-01-wxy';
const home = 'Hom-e1-vc1';
const edit = (text: string, key: string, value: unknown, id = nav) => {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, value));
};
const field = (text: string, key: string, id = nav) => inspect(openDocument(text), id)!.sections.flatMap(s => s.fields).find(f => f.id === key);
const wrap = (contents: string) => story.replace('title="Home" id="Nvi-01-wxy"/>', `title="Home" id="Nvi-01-wxy">${contents}</navigationItem>`);

test('a single button becomes a group without losing its id, custom payload or target', () => {
	const button = '<barButtonItem key="leftBarButtonItem" id="Btn-02-abc" title="Back"><future value="keep"/><connections><action selector="back:" destination="Fr2-st-rsp" id="Act-02-abc"/></connections></barButtonItem>';
	const source = wrap(button);
	expect(field(source, 'leftBarButtonCount')).toMatchObject({ type: 'int', label: 'Left Buttons', value: 1, min: 1, max: 17 });
	let text = edit(source, 'leftBarButtonCount', 3);
	expect(text).toContain(button.replace(' key="leftBarButtonItem"', ''));
	expect(text).not.toContain('key="leftBarButtonItem"');
	expect(field(text, 'leftBarButtonCount')!.value).toBe(3);
	expect(field(text, 'rightBarButtonCount')!.value).toBe(0);
	expect(edit(text, 'leftBarButtonCount', 3)).toBe(text);
	const doc = openDocument(text);
	expect(doc.duplicates).toBeUndefined();
	expect(doc.connections.get('Act-02-abc').owner.id).toBe('Btn-02-abc');
	expect(doc.objects.get('Btn-02-abc').parent.id).toBe(nav);
	expect(kindsFor(doc, nav)).toContain('barButtonItem');
	const right = addObject(doc, nav, 'barButtonItem');
	text = applyEdits(text, right.edits);
	expect(field(text, 'rightBarButtonCount')!.value).toBe(1);
	expect(kindsFor(openDocument(text), nav)).not.toContain('barButtonItem');
	expect(() => edit(text, 'leftBarButtonCount', 2)).toThrow(/delete/i);
	expect(() => edit(text, 'leftBarButtonCount', 20)).toThrow();
	expect(() => edit(text, 'rightBarButtonCount', 1.25)).toThrow();
});

test('left and right groups support explicit reorder and deletion while keeping the back button', () => {
	const back = '<barButtonItem key="backBarButtonItem" title="Previous" id="Bck-01-abc"/>';
	let text = edit(wrap(back), 'rightBarButtonCount', 1);
	expect(text).toContain('key="rightBarButtonItem"');
	text = edit(text, 'rightBarButtonCount', 2);
	text = edit(text, 'leftBarButtonCount', 2);
	const doc = openDocument(text);
	const right = doc.objects.get(nav).children.filter(kid => kid.el.parent.name === 'rightBarButtonItems');
	expect(right).toHaveLength(2);
	text = applyEdits(text, reorder(doc, right[1].id, 'back'));
	expect(text.indexOf(right[1].id)).toBeLessThan(text.indexOf(right[0].id));
	for (const button of right) text = applyEdits(text, deleteObject(openDocument(text), button.id));
	expect(text).toContain(back);
	expect(text).not.toContain('rightBarButtonItem');
	expect(field(text, 'leftBarButtonCount')!.value).toBe(2);
	expect(field(text, 'rightBarButtonCount')!.value).toBe(0);
});

test('controller toolbar buttons are visible and independently editable without touching the view', () => {
	let text = edit(story, 'toolbarButtonCount', 2, home);
	let doc = openDocument(text);
	const buttons = doc.objects.get(home).children.filter(kid => kid.tag === 'barButtonItem');
	expect(buttons).toHaveLength(2);
	expect(buttons[0].el.parent.name).toBe('toolbarItems');
	text = edit(text, 'title', 'Save', buttons[0].id);
	text = edit(text, 'toolbarButtonCount', 3, home);
	doc = openDocument(text);
	expect(attr(doc.objects.get(buttons[0].id).el, 'title')).toBe('Save');
	expect(field(text, 'toolbarButtonCount', home)!.value).toBe(3);
	expect(field(text, 'toolbarButtonCount', nav)).toBeUndefined();
	expect(field(text, 'toolbarButtonCount', 'Nv1-aB-c2d')).toBeUndefined();
	expect(text.slice(text.indexOf('<view '), text.indexOf('</view>'))).toEqual(story.slice(story.indexOf('<view '), story.indexOf('</view>')));
});

test('navigation buttons use a compatible style and system items cannot silently ignore custom titles or images', () => {
	const source = edit(story, 'rightBarButtonCount', 2);
	const button = openDocument(source).objects.get(nav).children.find(child => child.tag === 'barButtonItem');
	expect(field(source, 'style', button.id)?.value).toBe('bordered');
	expect(() => edit(source, 'style', 'plain', button.id)).toThrow();
	expect(() => edit(source, 'systemItem', 'save', button.id)).toThrow(/clear/i);
	const cleared = edit(source, 'title', '', button.id);
	expect(() => edit(cleared, 'systemItem', 'close', button.id)).toThrow();
	expect(field(edit(cleared, 'systemItem', 'flexibleSpace', button.id), 'systemItem', button.id)!.value).toBe('flexibleSpace');
	expect(field(edit(cleared, 'systemItem', 'fixedSpace', button.id), 'systemItem', button.id)!.value).toBe('fixedSpace');
	const symbol = edit(cleared, 'imageSystemName', 'heart', button.id);
	expect(() => edit(symbol, 'systemItem', 'save', button.id)).toThrow(/clear/i);
	const system = edit(cleared, 'systemItem', 'save', button.id);
	expect(() => edit(system, 'title', 'Done', button.id)).toThrow(/system item/i);
	expect(() => edit(system, 'imageSystemName', 'checkmark', button.id)).toThrow(/system item/i);
	const custom = edit(edit(system, 'systemItem', '', button.id), 'title', 'Done', button.id);
	expect(field(custom, 'title', button.id)!.value).toBe('Done');
	const tab = '<document targetRuntime="iOS.CocoaTouch"><objects><tabBarItem systemItem="favorites" id="tab"/></objects></document>';
	expect(() => edit(tab, 'image', 'Logo', 'tab')).toThrow(/system item/i);
	expect(() => edit(tab, 'title', 'Profile', 'tab')).toThrow(/system item/i);
});

test('ambiguous button lists cannot hijack a keyed item or overwrite metadata', () => {
	const single = '<barButtonItem key="leftBarButtonItem" id="Bti-02-xyz"/>';
	for (const data of [
		single + '<leftBarButtonItems/>', '<leftBarButtonItems/><leftBarButtonItems/>',
		'<leftBarButtonItems><object id="Bti-02-xyz"/></leftBarButtonItems>',
		'<leftBarButtonItems ref="other"/>', '<leftBarButtonItems><barButtonItem id="Ttl-lb-001"/></leftBarButtonItems>',
		'<view key="leftBarButtonItem" id="Bti-02-xyz"/>',
	]) expect(() => edit(wrap(data), 'leftBarButtonCount', 4)).toThrow();
	const text = edit(wrap('<leftBarButtonItems><!-- keep --></leftBarButtonItems>'), 'leftBarButtonCount', 2);
	expect(text).toContain('<!-- keep -->');
	expect(field(text, 'leftBarButtonCount')!.value).toBe(2);
});

test('center groups edit a representative independently from ordered button actions', () => {
	let doc = openDocument(story);
	expect(kindsFor(doc, nav)).toContain('barButtonItemGroup');
	const created = addObject(doc, nav, 'barButtonItemGroup');
	const group = created.id;
	let text = applyEdits(story, created.edits);
	expect(field(text, 'centerGroupCount')?.value).toBe(1);
	expect(field(text, 'itemCount', group)?.value).toBe(1);
	text = edit(text, 'itemCount', 2, group);
	text = edit(text, 'collapsedTitle', 'Format', group);
	text = edit(text, 'customizationDisposition', 'movable', group);
	text = edit(text, 'shouldAlsoShowInOverflow', true, group);
	text = edit(text, 'customizationIdentifier', 'format-tools', group);
	doc = openDocument(text);
	const [representative, first, second] = doc.objects.get(group).children;
	expect(attr(representative.el, 'key')).toBe('representativeItem');
	expect(attr(representative.el, 'title')).toBe('Format');
	text = edit(text, 'title', 'Style', representative.id);
	expect(field(text, 'collapsedTitle', group)?.value).toBe('Style');
	text = edit(text, 'title', 'Bold', first.id);
	text = edit(text, 'title', 'Italic', second.id);
	text = applyEdits(text, reorder(openDocument(text), second.id, 'back'));
	expect(text.indexOf(second.id)).toBeLessThan(text.indexOf(first.id));
	text = edit(text, 'centerGroupCount', 2);
	doc = openDocument(text);
	const other = doc.objects.get(nav).children.find(item => item.tag === 'barButtonItemGroup' && item.id !== group);
	expect(doc.duplicates).toBeUndefined();
	expect(() => edit(text, 'customizationIdentifier', 'format-tools', other.id)).toThrow(/identifier/i);
	expect(() => edit(text, 'customizationDisposition', 'random', group)).toThrow();
	text = applyEdits(text, reorder(doc, other.id, 'back'));
	expect(text.indexOf(other.id)).toBeLessThan(text.indexOf(group));
	text = applyEdits(text, deleteObject(openDocument(text), group));
	expect(text).not.toContain(first.id);
	expect(field(text, 'centerGroupCount')?.value).toBe(1);
	text = applyEdits(text, deleteObject(openDocument(text), other.id));
	expect(text).not.toContain('centerItemGroups');
});

test('ambiguous center collections and representative references stay untouched', () => {
	const aliased = wrap('<centerItemGroups ref="remote"/>');
	expect(field(aliased, 'centerGroupCount')).toBeUndefined();
	expect(kindsFor(openDocument(aliased), nav)).not.toContain('barButtonItemGroup');
	const text = wrap('<centerItemGroups><barButtonItemGroup id="Grp-01-foo"><barButtonItem key="representativeItem" ref="other"/></barButtonItemGroup></centerItemGroups>');
	expect(field(text, 'collapsedTitle', 'Grp-01-foo')).toBeUndefined();
	expect(() => edit(text, 'collapsedTitle', 'Oops', 'Grp-01-foo')).toThrow();
	expect(kindsFor(openDocument(story.replace('iOS.CocoaTouch', 'AppleTV')), nav)).not.toContain('barButtonItemGroup');
});
