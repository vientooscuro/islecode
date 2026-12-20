import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { IDEA, type Keybinding, outputs, status } from './generate.ts';
import { absent, mapping, pending } from './mapping.ts';
import { chord, Keymaps, macFromParent, type Shortcuts } from './source.ts';

const extension = join(import.meta.dir, '../../../extensions/idea-keymap');
const shortcuts = JSON.parse(readFileSync(join(import.meta.dir, 'shortcuts.json'), 'utf8')) as Shortcuts;
const rules = JSON.parse(readFileSync(join(extension, 'package.json'), 'utf8')).contributes.keybindings as Keybinding[];

test('the extension is what the generator writes', () => {
	const { packageJson, readme } = outputs();
	expect(readFileSync(join(extension, 'package.json'), 'utf8')).toBe(packageJson);
	expect(readFileSync(join(extension, 'README.md'), 'utf8')).toBe(readme);
});

test('every IDEA action with a key is mapped or has a reason', () => {
	expect(Object.keys(shortcuts).filter(action => status(action).status === 'unknown')).toEqual([]);
	expect([...Object.keys(mapping), ...Object.keys(pending), ...Object.keys(absent)].filter(action => !(action in shortcuts))).toEqual([]);
});

test('every rule waits for the setting', () => {
	expect(rules.filter(rule => rule.when !== IDEA && !rule.when.startsWith(`${IDEA} && `))).toEqual([]);
});

// contextkey.rs multiplies `||` out when it parses a condition, and every window start parses them all.
test('no condition multiplies out', () => {
	expect(rules.filter(rule => rule.when.split('||').length > 4).map(rule => rule.when)).toEqual([]);
});

test('Option with a character stays a character in a text on macOS', () => {
	const typing = rules.filter(rule => /^(shift\+)?alt\+([a-z0-9]|space|[^\w\s])$/.test(rule.mac ?? ''));
	expect(typing.filter(rule => !rule.when.includes('!inputFocus'))).toEqual([]);
});

test('Java key strokes become chords', () => {
	expect(['control shift N', 'meta OPEN_BRACKET', 'shift alt 9', 'ctrl F12', 'NUMPAD3', 'alt DIVIDE', 'meta HELP'].map(chord))
		.toEqual(['ctrl+shift+n', 'cmd+[', 'shift+alt+9', 'ctrl+f12', 'numpad3', 'alt+numpad_divide', undefined]);
	expect(['ctrl+shift+n', 'ctrl+cmd+g', 'shift shift', 'ctrl+numpad_multiply 1'].map(macFromParent)).toEqual(['shift+cmd+n', 'ctrl+cmd+g', 'shift shift', 'cmd+numpad_multiply 1']);
});

test('a child keymap inherits, replaces and removes shortcuts', () => {
	const key = (stroke: string) => `<keyboard-shortcut first-keystroke="${stroke}"/>`;
	const parent = `<keymap name="$default"><action id="Kept">${key('control A')}</action><action id="Replaced">${key('control B')}</action><action id="Gone">${key('control C')}</action>
		<!-- <action id="Comment">${key('control D')}</action> --></keymap>`;
	const child = `<keymap name="Mac OS X 10.5+" parent="$default"><action id="Replaced">${key('meta X')}</action><action id="Gone"/></keymap>`;
	const plugin = `<actions><action id="Bound" use-shortcut-of="Replaced"/><group id="G"><action id="Added"><keyboard-shortcut keymap="$default" first-keystroke="control E"/>
		<keyboard-shortcut keymap="Mac OS X 10.5+" first-keystroke="meta Y" replace-all="true"/></action></group>
		<action id="Removed"><keyboard-shortcut keymap="$default" first-keystroke="control F"/><keyboard-shortcut keymap="Mac OS X 10.5+" first-keystroke="meta F" remove="true"/></action></actions>`;
	const keymaps = new Keymaps([parent, child], [plugin]);
	const mac = (action: string) => keymaps.keys('Mac OS X 10.5+', action);
	expect([mac('Kept'), mac('Replaced'), mac('Gone'), mac('Bound'), mac('Added'), mac('Removed')]).toEqual([['cmd+a'], ['cmd+x'], [], ['cmd+x'], ['cmd+y'], []]);
	expect(['Gone', 'Bound', 'Added', 'Removed', 'Comment'].map(action => keymaps.keys('$default', action))).toEqual([['ctrl+c'], ['ctrl+b'], ['ctrl+e'], ['ctrl+f'], []]);
});

test('the keys of a few actions are IDEA\'s own', () => {
	const keys = (action: string) => [shortcuts[action].mac, shortcuts[action].win, shortcuts[action].linux];
	expect(keys('GotoDeclaration')).toEqual([['cmd+b'], ['ctrl+b'], ['ctrl+b']]);
	expect(keys('Run')).toEqual([['ctrl+r'], ['shift+f10'], ['shift+f10']]);
	expect(keys('ShowUsages')).toEqual([['alt+cmd+f7'], ['ctrl+alt+f7'], ['ctrl+alt+7']]);
});
