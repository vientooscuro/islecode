// Resolves IntelliJ IDEA's default keymaps from a checkout of JetBrains/intellij-community: the keymap files with their
// parents, then the shortcuts the platform, Git, GitHub and terminal descriptors add to them. The rules are
// platform-impl's KeymapImpl.kt (own, else bound, else parent shortcuts) and MacOSDefaultKeymap.kt (Ctrl and Cmd swap on
// the way from the parent).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The keymap IDEA picks on each OS (DefaultKeymap.kt `defaultKeymapName`); on Linux the one without a desktop's own changes. */
export const KEYMAPS = { mac: 'Mac OS X 10.5+', win: '$default', linux: 'Default for XWin' } as const;
export type Platform = keyof typeof KEYMAPS;
/** Action id to its keys on each OS, as VS Code writes them. */
export type Shortcuts = Record<string, Record<Platform, string[]>>;

const PARENTS: Record<string, string | undefined> = { 'Mac OS X 10.5+': '$default', 'Default for XWin': '$default' };

interface Tag { name: string; attributes: Record<string, string>; closing: boolean; empty: boolean }

function* tags(xml: string): Generator<Tag> {
	const text = xml.replace(/<!--[\s\S]*?-->/g, '');
	for (const [, slash, name, attributes, empty] of text.matchAll(/<(\/?)([\w.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g)) {
		const entries = [...attributes.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(([, key, double, single]) => [key, double ?? single]);
		yield { name, attributes: Object.fromEntries(entries), closing: slash === '/', empty: empty === '/' };
	}
}

const MODIFIERS: Record<string, string> = { control: 'ctrl', ctrl: 'ctrl', shift: 'shift', alt: 'alt', meta: 'cmd' };
const ORDER = ['ctrl', 'shift', 'alt', 'cmd'];
const KEYS: Record<string, string> = {
	BACK_SPACE: 'backspace', PAGE_UP: 'pageup', PAGE_DOWN: 'pagedown', COMMA: ',', PERIOD: '.', SLASH: '/', BACK_SLASH: '\\', OPEN_BRACKET: '[',
	CLOSE_BRACKET: ']', MINUS: '-', EQUALS: '=', SEMICOLON: ';', QUOTE: "'", BACK_QUOTE: '`', ADD: 'numpad_add', SUBTRACT: 'numpad_subtract',
	MULTIPLY: 'numpad_multiply', DIVIDE: 'numpad_divide', DECIMAL: 'numpad_decimal',
};
const PLAIN = /^([A-Z0-9]|F\d\d?|ENTER|DELETE|INSERT|ESCAPE|SPACE|TAB|UP|DOWN|LEFT|RIGHT|HOME|END)$/;

/** Java's `KeyStroke.getKeyStroke` syntax as a VS Code chord; undefined for a key VS Code cannot name. */
export function chord(keystroke: string): string | undefined {
	const words = keystroke.trim().split(/\s+/);
	const key = words.pop()!;
	const modifiers = words.map(word => MODIFIERS[word.toLowerCase()]);
	const name = KEYS[key.toUpperCase()] ?? (key.startsWith('NUMPAD') ? `numpad${key.slice(6)}` : PLAIN.test(key.toUpperCase()) ? key.toLowerCase() : undefined);
	if (!name || modifiers.includes(undefined as never)) return undefined;
	return [...ORDER.filter(modifier => modifiers.includes(modifier)), name].join('+');
}

/** A `keyboard-shortcut` or `keyboard-gesture-shortcut` element as VS Code's key. */
function shortcut(tag: Tag): string | undefined {
	if (tag.name === 'keyboard-gesture-shortcut') {
		const modifier = MODIFIERS[tag.attributes.keystroke.split(/\s+/).pop()!.toLowerCase()];
		return tag.attributes.modifier === 'dblClick' && modifier ? `${modifier} ${modifier}` : undefined;
	}
	const strokes = [tag.attributes['first-keystroke'], tag.attributes['second-keystroke']].filter(Boolean).map(chord);
	return strokes.includes(undefined) ? undefined : strokes.join(' ');
}

/** MacOSDefaultKeymap.kt `mapModifiers`: gestures stay, key strokes swap Ctrl and Cmd. */
export function macFromParent(key: string): string {
	if (/^(\w+) \1$/.test(key)) return key;
	return key.split(' ').map(stroke => {
		const [name, ...reversed] = stroke.split(/\+(?=.)/).reverse();
		const modifiers = reversed.map(modifier => ({ ctrl: 'cmd', cmd: 'ctrl' })[modifier] ?? modifier);
		return [...ORDER.filter(modifier => modifiers.includes(modifier)), name].join('+');
	}).join(' ');
}

export class Keymaps {
	private readonly own = new Map<string, Map<string, string[]>>();
	private readonly bindings = new Map<string, string>();

	constructor(keymapFiles: string[], descriptors: string[]) {
		for (const xml of keymapFiles) this.readKeymap(xml);
		const parsed = descriptors.map(xml => [...tags(xml)]);
		for (const tag of parsed.flat()) if (tag.attributes.id && tag.attributes['use-shortcut-of']) this.bindings.set(tag.attributes.id, tag.attributes['use-shortcut-of']);
		// A parent is complete before a child edits the shortcuts it inherits.
		for (const keymap of [...this.own.keys()].sort((a, b) => Number(a in PARENTS) - Number(b in PARENTS))) for (const list of parsed) this.applyDescriptor(keymap, list);
	}

	private readKeymap(xml: string) {
		const own = new Map<string, string[]>();
		let action = '';
		for (const tag of tags(xml)) {
			if (tag.name === 'keymap' && !tag.closing) {
				if (tag.attributes.parent !== PARENTS[tag.attributes.name]) throw new Error(`${tag.attributes.name} has the parent ${tag.attributes.parent}: update PARENTS`);
				this.own.set(tag.attributes.name, own);
			}
			if (tag.name === 'action' && !tag.closing) own.set(action = tag.attributes.id, []);
			if (tag.name.startsWith('keyboard-')) {
				const key = shortcut(tag);
				if (key) own.get(action)!.push(key);
			}
		}
	}

	private applyDescriptor(keymap: string, list: Tag[]) {
		const own = this.own.get(keymap)!;
		const open: string[] = [];
		for (const tag of list) {
			if (['action', 'group', 'reference'].includes(tag.name)) {
				if (tag.closing) open.pop();
				else if (!tag.empty) open.push(tag.attributes.id ?? tag.attributes.class?.split('.').pop() ?? tag.attributes.ref ?? '');
			}
			if (!tag.name.startsWith('keyboard-') || tag.closing || tag.attributes.keymap !== keymap) continue;
			const action = open.at(-1)!;
			const key = shortcut(tag);
			let keys = this.keys(keymap, action);
			if (tag.attributes['replace-all'] === 'true') keys = [];
			if (key) keys = keys.filter(existing => existing !== key);
			if (key && tag.attributes.remove !== 'true') keys.push(key);
			own.set(action, keys);
		}
	}

	actions(): string[] {
		return [...new Set([...[...this.own.values()].flatMap(own => [...own.keys()]), ...this.bindings.keys()])].sort();
	}

	/** KeymapImpl.kt `getShortcutList`. An action without shortcuts in a child keymap lost its parent's. */
	keys(keymap: string, action: string): string[] {
		const own = this.own.get(keymap)!;
		const bound = this.bindings.get(action);
		const direct = own.get(action) ?? (bound ? own.get(bound) : undefined);
		if (direct) return [...direct];
		const parent = PARENTS[keymap];
		const inherited = parent ? this.keys(parent, action) : [];
		return keymap === KEYMAPS.mac ? inherited.map(macFromParent) : inherited;
	}
}

export function readShortcuts(checkout: string): Shortcuts {
	const read = (path: string) => readFileSync(join(checkout, path), 'utf8');
	const keymaps = Object.values(KEYMAPS).map(name => read(`platform/platform-resources/src/keymaps/${name}.xml`));
	const descriptors = ['platform', 'plugins/git4idea', 'plugins/terminal', 'plugins/github']
		.flatMap(folder => [...new Bun.Glob(`${folder}/**/*.xml`).scanSync(checkout)])
		.filter(path => !/\/keymaps\/|[tT]est/.test(path))
		.sort()
		.map(read)
		.filter(xml => /keyboard-shortcut|use-shortcut-of/.test(xml));
	const resolved = new Keymaps(keymaps, descriptors);
	const shortcuts: Shortcuts = {};
	for (const action of resolved.actions()) {
		const keys = { mac: resolved.keys(KEYMAPS.mac, action), win: resolved.keys(KEYMAPS.win, action), linux: resolved.keys(KEYMAPS.linux, action) };
		if (Object.values(keys).some(list => list.length)) shortcuts[action] = keys;
	}
	return shortcuts;
}
