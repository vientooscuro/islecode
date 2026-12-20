import { expect, test } from 'bun:test';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, deleteObject, kindsFor } from '../lib/structure.js';
import { newStoryboard } from '../lib/templates.js';
import { applyEdits, attr } from '../lib/xml.js';

const xml = (kids: string) => `<document targetRuntime="iOS.CocoaTouch"><objects><viewController id="vc">${kids}</viewController></objects></document>`;
const command = (id: string, key: string, flags: number, extra = '') =>
	`<keyCommand input="${key}" modifierFlags="${flags}" actionName="copy:" discoverabilityTitle="Copy" id="${id}"${extra}/>`;
const add = (text: string, id = 'vc') => {
	const next = addObject(openDocument(text), id, 'keyCommand');
	return { id: next.id, text: applyEdits(text, next.edits) };
};
const field = (text: string, id: string, key: string) => inspect(openDocument(text), id)!.sections.flatMap(group => group.fields).find(f => f.id === key);
const edit = (text: string, id: string, key: string, value: unknown) => {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, value));
};

test('controller key commands never replace standard shortcuts or another authored combination', () => {
	const copy = command('original', 'c', 1048576, ' vendor="retain"');
	const custom = command('custom', 'K', 1703936);
	const source = xml('<keyCommands>' + copy + custom + '</keyCommands>');
	const first = add(source);
	const second = add(first.text);
	const doc = openDocument(second.text);
	expect(inspect(doc, 'original')!.name).toBe('Copy · ⌘C');
	expect(inspect(doc, first.id)!.name).not.toBe(inspect(doc, second.id)!.name);
	expect(second.text).toContain(copy);
	expect(second.text).toContain(custom);
	expect(doc.objects.get(first.id).parent.id).toBe('vc');
	expect(doc.objects.get(first.id).kind).toBe('item');
	expect(doc.objects.get('vc').children.map(kid => kid.id)).toEqual(['original', 'custom', first.id, second.id]);
	const firstKey = attr(doc.objects.get(first.id).el, 'input');
	expect(firstKey).not.toBe('k');
	expect(firstKey).not.toBe(attr(doc.objects.get(second.id).el, 'input'));
	expect(field(second.text, first.id, 'modifierCommand')?.value).toBe(true);
	expect(field(second.text, first.id, 'modifierOption')?.value).toBe(true);
	expect(field(second.text, first.id, 'modifierShift')?.value).toBe(true);
	expect(() => edit(second.text, first.id, 'input', 'k')).toThrow(/already/);
	expect(() => edit(second.text, second.id, 'input', firstKey)).toThrow(/already/);
	expect(() => edit(second.text, first.id, 'modifierFlags', 0)).toThrow();
	expect(() => add(second.text, first.id)).toThrow();
});

test('editing the last modifier rejects collisions and preserves future numeric flags', () => {
	const source = xml('<keyCommands>' + command('a', 'C', 1048576) + command('b', 'c', 1179648) +
		command('other', 'x', 2 ** 40, ' vendor="future"') + '</keyCommands>');
	expect(() => edit(source, 'b', 'modifierShift', false)).toThrow(/already/);
	const text = edit(source, 'other', 'modifierControl', true);
	expect(text).toContain(command('other', 'x', 2 ** 40 + 262144, ' vendor="future"'));
	expect(edit(text, 'other', 'modifierControl', true)).toBe(text);
	expect(edit(text, 'other', 'modifierControl', false)).toBe(source);
	const none = edit(source, 'a', 'modifierCommand', false);
	expect(attr(openDocument(none).objects.get('a').el, 'modifierFlags')).toBeUndefined();
	expect(field(none, 'a', 'modifierCommand')?.value).toBe(false);
});

test('a key command requires a title, a single key and a one-argument selector', () => {
	const first = add(xml(''));
	expect(inspect(openDocument(first.text), first.id)?.cls).toBe('UIKeyCommand');
	let text = edit(first.text, first.id, 'discoverabilityTitle', 'Select & Copy');
	text = edit(text, first.id, 'actionName', 'selectAll:');
	text = edit(text, first.id, 'input', 'é');
	expect(field(text, first.id, 'discoverabilityTitle')?.value).toBe('Select & Copy');
	expect(field(text, first.id, 'actionName')?.value).toBe('selectAll:');
	expect(field(text, first.id, 'input')?.value).toBe('é');
	for (const input of ['', 'ab', '\n', 'not a key']) expect(() => edit(text, first.id, 'input', input)).toThrow();
	for (const selector of ['', 'copy', 'paste:extra:', 'bad value:', 'copy:()']) expect(() => edit(text, first.id, 'actionName', selector)).toThrow();
	expect(() => edit(text, first.id, 'discoverabilityTitle', '   ')).toThrow();
	expect(() => edit(text, first.id, 'modifierShift', 'YES')).toThrow();
});

test('only a distinct controller owns key commands and deleting the last one preserves comments and unrelated connections', () => {
	const source = newStoryboard();
	const story = openDocument(source);
	const owner = story.initialViewController!;
	const root = story.objects.get(owner).children.find(kid => kid.kind === 'view');
	expect(kindsFor(story, owner)).toContain('keyCommand');
	expect(kindsFor(story, root.id)).not.toContain('keyCommand');
	const first = add(source, owner);
	const second = add(first.text, owner);
	const remaining = applyEdits(second.text, deleteObject(openDocument(second.text), second.id));
	expect(remaining).toBe(first.text);
	expect(applyEdits(remaining, deleteObject(openDocument(remaining), first.id))).toBe(source);
	const marked = '<keyCommands><!-- Keep --></keyCommands><connections><outlet property="custom" destination="vc" id="link"/></connections>';
	const extra = add(xml(marked));
	const after = applyEdits(extra.text, deleteObject(openDocument(extra.text), extra.id));
	expect(after).toContain('<!-- Keep -->');
	expect(after).toContain('<outlet property="custom" destination="vc" id="link"/>');
	expect(() => add(source.replace('<document ', '<document launchScreen="YES" '), owner)).toThrow();
	for (const body of ['<keyCommands/><keyCommands/>', '<keyCommands ref="existing"/>', '<keyCommands><unknown/></keyCommands>',
		'<keyCommands>' + command('x', 'a', 0) + command('x', 'b', 0) + '</keyCommands>',
		'<keyCommands>' + command('x', 'a', 0).replace('modifierFlags="0"', 'modifierFlags="invalid"') + '</keyCommands>']) {
		expect(() => add(xml(body))).toThrow();
	}
	const unsafe = xml('<keyCommands ref="other">' + command('blocked', 'x', 0) + '</keyCommands>');
	expect(() => deleteObject(openDocument(unsafe), 'blocked')).toThrow();
	expect(() => edit(unsafe, 'blocked', 'modifierControl', true)).toThrow();
});
