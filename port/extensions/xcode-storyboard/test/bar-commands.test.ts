import { expect, test } from 'bun:test';
import { connectionElement, addConnectionEdits } from '../lib/codeconn.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, deleteObject, kindsFor } from '../lib/structure.js';
import { applyEdits } from '../lib/xml.js';

function menu(attrs = '', children = '') {
	return `<document targetRuntime="iOS.CocoaTouch"><objects><viewController id="owner">
		<navigationItem id="nav"><barButtonItem id="item"><menu key="menu" id="menu"><children>
			<command title="Copy"${attrs} id="cmd">${children}</command>
		</children></menu></barButtonItem></navigationItem>
	</viewController></objects></document>`;
}
const fields = (text: string, id = 'cmd') => inspect(openDocument(text), id)!.sections.flatMap(section => section.fields);
const value = (text: string, key: string, id = 'cmd') => fields(text, id).find(field => field.id === key)?.value;
function edit(text: string, key: string, next: unknown, id = 'cmd') {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, next));
}

test('Localize writes the two command flags together without changing the controller shortcut', () => {
	const source = menu(' future="keep"').replace('</viewController>', '<keyCommands><keyCommand input="s" id="old"/></keyCommands></viewController>');
	expect(value(source, 'localizationMode')).toBe('automatic');
	const unmirrored = edit(source, 'localizationMode', 'withoutMirroring');
	expect(unmirrored).toContain('mirroring="NO"');
	expect(unmirrored).not.toContain('localization=');
	const never = edit(unmirrored, 'localizationMode', 'never');
	expect(never).toContain('localization="NO"');
	expect(value(never, 'localizationMode')).toBe('never');
	expect(edit(never, 'localizationMode', 'never')).toBe(never);
	expect(edit(never, 'localizationMode', 'automatic')).toBe(source);
	expect(value(menu(' localization="NO"'), 'localizationMode')).toBe('never');
	expect(fields(never).filter(field => field.id.startsWith('property') && field.id !== 'propertyListString').map(field => field.label)).toEqual(['Future']);
	expect(() => edit(never, 'localizationMode', 'sometimes')).toThrow();
	expect(() => edit(never, 'localizationMode', '')).toThrow();
	expect(() => edit(never, 'localizationMode', 'automatic', 'old')).toThrow();
	expect(() => edit(menu(' mirroring="future"'), 'localizationMode', 'never')).toThrow();
});

test('Property List handles XML attributes and multiline strings while protecting references and metadata', () => {
	const source = menu(' future="unmodified"', '<connections><action selector="copy:" destination="owner" id="Act-aa-bbb"/></connections>');
	const property = '{label = "red & blue";\nsize = 123;}';
	expect(fields(source).find(field => field.id === 'propertyListString')).toMatchObject({ value: '', multiline: true });
	const changed = edit(source, 'propertyListString', property);
	expect(value(changed, 'propertyListString')).toBe(property);
	expect(edit(changed, 'propertyListString', '')).toBe(source);
	const nested = source.replace('<connections>', '<string key="propertyListString">first\nsecond</string><connections>');
	expect(value(nested, 'propertyListString')).toBe('first\nsecond');
	expect(value(edit(nested, 'propertyListString', property), 'propertyListString')).toBe(property);
	expect(edit(nested, 'propertyListString', '')).toBe(source);
	for (const changed of [nested.replace('first\nsecond', '<object ref="owner"/>'),
		nested.replace('<string ', '<string ref="x" '), nested.replace('title="Copy"', 'title="Copy" propertyListString="ambiguous"')]) {
		expect(() => edit(changed, 'propertyListString', 'new')).toThrow();
	}
});

test('a menu command accepts a single eventless action and retains it when editing the command', () => {
	const source = menu();
	const doc = openDocument(source);
	expect(inspect(doc, 'cmd')!.connections).toMatchObject({ action: true, events: [] });
	const action = { source: 'cmd', controller: 'owner', name: 'copy', event: undefined, existing: false, collection: false };
	const { owner, spec } = connectionElement(doc, 'action', action);
	const linked = applyEdits(source, addConnectionEdits(doc, owner, spec));
	const next = openDocument(edit(linked, 'propertyListString', 'Copy'));
	expect(next.objects.get('cmd').connections[0]).toMatchObject({ selector: 'copy:', destination: 'owner' });
	expect(inspect(next, 'cmd')!.connections.action).toBe(false);
	expect(() => connectionElement(next, 'action', { ...action, name: 'save' })).toThrow(/already/);
	expect(() => connectionElement(doc, 'action', { ...action, event: 'touchUpInside' })).toThrow();
});

test('a menu command can move a broken shortcut to its controller and clear an image without losing the action', () => {
	const action = '<connections><action selector="share:" destination="owner" id="Act-ab-sdf"/></connections>';
	const flags = '<keyModifierFlags key="modifierFlags" command="YES" option="YES"/>';
	const icon = '<imageReference key="image" catalog="system" image="square.and.arrow.up"/>';
	const original = menu(' future="keep" input="k"', flags + icon + action);
	const choice = fields(original).find(item => item.id === 'commandShortcut');
	expect(choice).toMatchObject({ value: 'keep', labels: { keep: '⌥⌘K', 'move-owner': 'Move to View Controller' } });
	const moved = edit(original, 'commandShortcut', 'move-owner');
	expect(moved).toContain(icon + action);
	expect(moved).toContain('future="keep"');
	const key = openDocument(moved).objects.get('owner')!.children.find(item => item.tag === 'keyCommand');
	expect(value(moved, 'input', key.id)).toBe('k');
	expect(value(moved, 'modifierOption', key.id)).toBe(true);
	expect(value(moved, 'modifierCommand', key.id)).toBe(true);
	expect(value(moved, 'actionName', key.id)).toBe('share:');
	expect(value(moved, 'discoverabilityTitle', key.id)).toBe('Copy');
	const cleared = edit(moved, 'commandImage', 'remove');
	expect(cleared).not.toContain(icon);
	expect(cleared).toContain(action);
	expect(edit(edit(original, 'commandShortcut', 'remove'), 'commandImage', 'remove')).toBe(menu(' future="keep"', action));
	expect(edit(menu(' image="Photo"'), 'commandImage', 'remove')).toBe(menu());
	const existing = '<keyCommands><keyCommand input="K" modifierFlags="1572864" id="dup"/></keyCommands>';
	const collision = original.replace('</viewController>', existing + '</viewController>');
	for (const source of [collision, original.replace('share:', 'share:forEvent:'), original.replace('input="k"', 'input="ab"')]) {
		expect(() => edit(source, 'commandShortcut', 'move-owner')).toThrow();
	}
	for (const source of [original.replace('command="YES"', 'command="YES" future="YES"'),
		original.replace(flags, flags + flags), original.replace('input="k"', 'input="k" modifierFlags="123"'),
		original.replace(flags, flags + '<reference key="input" ref="a"/>')]) {
		expect(() => edit(source, 'commandShortcut', 'remove')).toThrow();
	}
	expect(() => edit(original.replace('catalog="system"', 'id="x"'), 'commandImage', 'remove')).toThrow();
	expect(() => edit(original, 'commandShortcut', '')).toThrow();
});

function addAlternate(source: string) {
	const { id, edits } = addObject(openDocument(source), 'cmd', 'commandAlternate');
	return { id, text: applyEdits(source, edits) };
}
const remove = (text: string, id: string) => applyEdits(text, deleteObject(openDocument(text), id));

test('a command owns selectable alternates with independent modifiers and a responder selector', () => {
	const action = '<connections><action selector="share:" id="act" destination="owner"/></connections>';
	const source = menu(' future="retain"', action);
	const original = openDocument(source);
	expect(inspect(original, 'cmd')!.library).toContainEqual(expect.objectContaining({ kind: 'commandAlternate', parent: 'cmd', cls: 'UICommandAlternate' }));
	for (const parent of ['item', 'menu', 'owner']) expect(() => addObject(original, parent, 'commandAlternate')).toThrow();
	const first = addAlternate(source);
	const second = addAlternate(first.text);
	const doc = openDocument(second.text);
	expect(doc.objects.get('cmd').children.map(entry => entry.id)).toEqual([first.id, second.id]);
	expect(doc.objects.get(first.id).kind).toBe('item');
	expect(doc.objects.get(first.id).el.parent.name).toBe('alternates');
	expect(kindsFor(doc, first.id)).not.toContain('commandAlternate');
	expect(value(second.text, 'modifierOption', first.id)).toBe(true);
	expect(value(second.text, 'modifierShift', second.id)).toBe(true);
	let text = edit(second.text, 'title', 'Other & More', first.id);
	text = edit(text, 'actionName', 'shareAlternate:', first.id);
	text = edit(text, 'modifierShift', true, first.id);
	expect(value(text, 'title', first.id)).toBe('Other & More');
	expect(value(text, 'actionName', first.id)).toBe('shareAlternate:');
	expect(value(text, 'modifierShift', first.id)).toBe(true);
	expect(edit(text, 'modifierShift', true, first.id)).toBe(text);
	expect(() => edit(text, 'modifierOption', false, first.id)).toThrow(/already/);
	expect(() => edit(text, 'modifierShift', false, second.id)).toThrow(/modifier/i);
	expect(() => edit(text, 'actionName', 'invalid:selector!', first.id)).toThrow();
	expect(() => edit(text, 'modifierFlags', 123, first.id)).toThrow();
	expect(text).toContain(action);
	const linked = text.replace('<navigationItem', `<connections><outlet property="alt" destination="${first.id}" id="out"/></connections><navigationItem`);
	const retained = remove(linked, first.id);
	expect(retained).not.toContain('property="alt"');
	expect(value(retained, 'modifierShift', second.id)).toBe(true);
	expect(remove(retained, second.id).replace(/>\s+</g, '><')).toBe(source.replace(/>\s+</g, '><'));
});

test('unidentified alternates edit in place and can be moved to the outline without losing unknown fields', () => {
	const original = menu('', '<alternates><!--keep--><commandAlternate future="yes" actionName="find:"><string key="title">Find\nMore</string><keyModifierFlags key="modifierFlags" option="YES" future="YES"/></commandAlternate></alternates>');
	expect(openDocument(original).objects.get('cmd').children).toEqual([]);
	expect(value(original, 'alternate0Title')).toBe('Find\nMore');
	expect(fields(original).find(field => field.id === 'alternate0Title')?.indexed).toBe(true);
	let text = edit(original, 'alternate0Title', 'Find All');
	text = edit(text, 'alternate0ModifierCommand', true);
	text = edit(text, 'alternate0ModifierOption', false);
	expect(text).toContain('<string key="title">Find All</string>');
	expect(text).toContain('future="YES"');
	expect(text).not.toContain('option="YES"');
	const outlined = edit(text, 'alternate0ShowInOutline', true);
	const id = openDocument(outlined).objects.get('cmd').children[0].id;
	expect(outlined.replace(` id="${id}"`, '')).toBe(text);
	expect(value(outlined, 'modifierCommand', id)).toBe(true);
	expect(() => edit(outlined, 'alternate0Title', 'stale')).toThrow();
	expect(remove(outlined, id)).toContain('<alternates><!--keep--></alternates>');
});

test('alternate editing rejects ambiguous owners, identities and modifier representations', () => {
	const flags = '<keyModifierFlags key="modifierFlags" option="YES"/>';
	const item = `<commandAlternate id="alt" actionName="copy:">${flags}</commandAlternate>`;
	const source = menu('', `<alternates>${item}</alternates>`);
	for (const broken of [
		source.replace('<alternates>', '<alternates/><alternates>'),
		source.replace('<alternates>', '<alternates ref="other">'),
		source.replace(item, item + item),
		source.replace('id="alt"', 'ref="other" id="alt"'),
		source.replace('id="cmd"', 'id="owner"'),
		source.replace('targetRuntime=', 'launchScreen="YES" targetRuntime='),
	]) {
		expect(kindsFor(openDocument(broken), 'cmd')).not.toContain('commandAlternate');
		expect(() => edit(broken, 'title', 'Change', 'alt')).toThrow();
		expect(() => remove(broken, 'alt')).toThrow();
	}
	for (const broken of [source.replace(flags, flags + flags), source.replace(flags, '<reference key="modifierFlags" ref="x"/>'),
		source.replace('option="YES"', 'option="future"'), source.replace('id="alt"', 'modifierFlags="1" id="alt"')]) {
		expect(() => edit(broken, 'modifierShift', true, 'alt')).toThrow();
		expect(() => addAlternate(broken)).toThrow();
	}
	const legacy = source.replace(flags, '').replace('id="alt"', 'modifierFlags="524288" id="alt"');
	const changed = edit(legacy, 'modifierShift', true, 'alt');
	expect(changed).not.toContain('modifierFlags="524288"');
	expect(value(changed, 'modifierOption', 'alt')).toBe(true);
	expect(value(changed, 'modifierShift', 'alt')).toBe(true);
	expect(() => edit(legacy.replace('524288', '4294967296'), 'modifierShift', true, 'alt')).toThrow();
});
