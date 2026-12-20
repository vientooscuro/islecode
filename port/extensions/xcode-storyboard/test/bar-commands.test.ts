import { expect, test } from 'bun:test';
import { connectionElement, addConnectionEdits } from '../lib/codeconn.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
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
