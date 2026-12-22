#!/usr/bin/env bun
// Writes the keybindings of port/extensions/idea-keymap/package.json and the action lists of its README.md from
// mapping.ts (IDEA action to command) and shortcuts.json (IDEA action to keys).
//   port/tools/generate/idea-keymap/generate.ts                                writes both files
//   port/tools/generate/idea-keymap/generate.ts --source <intellij-community>  reads the keymaps again first: a checkout
//     with platform/, plugins/git4idea, plugins/github and plugins/terminal, at the commit of cgmanifest.json
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extraBindings, mapping, native, pending, unmapped, type Rule } from './mapping.ts';
import { type Platform, readShortcuts, type Shortcuts } from './source.ts';

const root = join(import.meta.dir, '../../../..');
const extension = join(root, 'port/extensions/idea-keymap');
const shortcutsFile = join(import.meta.dir, 'shortcuts.json');
const PLATFORMS: Platform[] = ['mac', 'win', 'linux'];

export const IDEA = "config.rscode.keymap == 'idea'";

export interface Keybinding { command: string; mac?: string; win?: string; linux?: string; when: string; args?: unknown }
interface DefaultRule { key: string; command: string; when?: string }

const read = (path: string) => readFileSync(join(root, path), 'utf8');
const app = 'native/crates/app/src';
const readDefaults = (os: string): DefaultRule[] => (JSON.parse(read(`${app}/keybindings/default-${os}.json`)) as DefaultRule[])
	.map(rule => ({ ...rule, key: canonical(rule.key) }))
	// keybindings.rs `parse_default_table` leaves them out.
	.filter(rule => !/^workbench\.action\.zoom(In|Out|Reset)$/.test(rule.command));
const DEFAULTS: Record<Platform, DefaultRule[]> = { mac: readDefaults('macos'), win: readDefaults('win'), linux: readDefaults('linux') };
const SKIPS_SHELL = new Set([...read(`${app}/terminal/skip_shell.rs`).matchAll(/"([^"]+)"/g)].map(match => match[1]));

/** What IDEA itself still runs while its terminal has the focus (TerminalEventDispatcher.kt, JBTerminalPanel.java `ACTIONS_TO_SKIP`). */
const IN_TERMINAL = new Set([
	'ActivateTerminalToolWindow', 'ActivateProjectToolWindow', 'ActivateFindToolWindow', 'ActivateRunToolWindow', 'ActivateDebugToolWindow', 'ActivateProblemsViewToolWindow',
	'ActivateStructureToolWindow', 'ActivateCommitToolWindow', 'ActivateVersionControlToolWindow', 'HideActiveWindow', 'HideAllWindows', 'NextProjectWindow', 'PreviousProjectWindow',
	'FindInPath', 'GotoAction', 'GotoFile', 'GotoClass', 'GotoSymbol', 'Vcs.Push', 'ShowSettings', 'RecentFiles', 'Switcher', 'ResizeToolWindowLeft', 'ResizeToolWindowRight',
	'ResizeToolWindowUp', 'ResizeToolWindowDown', 'MaximizeToolWindow', 'SearchEverywhere', 'RunAnything',
]);

function canonical(key: string): string {
	return key.split(' ').map(stroke => {
		const [name, ...modifiers] = stroke.split(/\+(?=.)/).reverse();
		return [...['ctrl', 'shift', 'alt', 'cmd', 'win', 'meta'].filter(modifier => modifiers.includes(modifier)), name].join('+');
	}).join(' ');
}

const and = (...terms: (string | undefined)[]) => terms.filter(Boolean).map(term => (terms.filter(Boolean).length > 1 && disjuncts(term!).length > 1 ? `(${term})` : term)).join(' && ');

/** The parts of a top-level `||`. */
function disjuncts(when: string): string[] {
	const parts = [''];
	let depth = 0;
	for (const token of when.split(/(\(|\)| \|\| )/)) {
		if (token === '(') depth++;
		if (token === ')') depth--;
		if (token === ' || ' && depth === 0) parts.push('');
		else parts[parts.length - 1] += token;
	}
	return parts;
}

/** Option with a character and no other command modifier types on macOS: such a key never goes to an action in a text. */
const types = (platform: Platform, key: string) => platform === 'mac' && /^(shift\+)?alt\+([a-z0-9]|space|[^\w\s])$/.test(key);

/** The `when` VS Code gives the command: the one on this key, else the first. */
function upstreamWhen(platform: Platform, command: string, key: string): string {
	for (const os of [platform, ...PLATFORMS]) {
		const rules = DEFAULTS[os].filter(rule => rule.command === command);
		if (rules.length) return (rules.find(rule => rule.key === key) ?? rules[0]).when ?? '';
	}
	throw new Error(`VS Code has no keybinding for ${command}: its rule needs a \`when\``);
}

/** The whole condition but the setting, or undefined where the key types a character. */
function condition(platform: Platform, action: string, rule: Rule, key: string): string | undefined {
	const when = rule.when ?? upstreamWhen(platform, rule.command, key);
	const positive = (name: string) => new RegExp(`(^|[^!\\w])${name}\\b`).test(when);
	const inEditor = positive('editorTextFocus') || positive('textInputFocus');
	if (types(platform, key)) {
		return inEditor ? undefined : and(when, '!inputFocus', '!terminalFocus');
	}
	const focused = disjuncts(when).every(part => /terminalFocus|(^|[^!\w])(editorTextFocus|textInputFocus|listFocus|editorFocus|\w+ViewletFocus|filesExplorerFocus|problemFocus|inQuickOpen|keybindingFocus|fileMatchOrMatchFocus|panelFocus|sideBarFocus)/.test(part));
	return and(
		when,
		!focused && !IN_TERMINAL.has(action) ? '!terminalFocus' : undefined,
		// Ctrl+letter edits text in macOS's own fields.
		platform === 'mac' && /^ctrl\+[a-z]$/.test(key) && !focused ? '(editorTextFocus || !inputFocus)' : undefined,
	);
}

interface Placed { action: string; platform: Platform; slot: string; key: string; command: string; args?: unknown; when: string; keepDefault: boolean; upstream?: boolean }

const rulesOf = (entry: Rule | Rule[]) => (Array.isArray(entry) ? entry : [entry]);
const actions: [string, Rule[]][] = [...Object.entries(mapping).map(([action, entry]) => [action, rulesOf(entry)] as [string, Rule[]]), ...Object.entries(pending).map(([action, { rules }]) => [action, rules] as [string, Rule[]])];

function place(shortcuts: Shortcuts, platform: Platform): Placed[] {
	const placed: Placed[] = [];
	for (const [action, rules] of actions) {
		rules.forEach((rule, index) => shortcuts[action][platform].forEach((key, position) => {
			const when = condition(platform, action, rule, key);
			if (when === undefined || (rule.firstKey && position > 0)) return;
			const keepDefault = rules.some(rule => rule.keepDefault);
			const slot = `${action}/${index}/${key === rule.primaryKey ? -1 : position}`;
			placed.push({ action, platform, slot, key, command: rule.command, args: rule.args, when, keepDefault, upstream: rule.when === undefined });
			// The terminal hands the shell every key without Cmd whose command is not on its list; runCommands is.
			if (IN_TERMINAL.has(action) && !key.includes('cmd+') && !/^(\w+) \1$/.test(key) && !SKIPS_SHELL.has(rule.command)) {
				const step = rule.args === undefined ? rule.command : { command: rule.command, args: rule.args };
				placed.push({ action, platform, slot: `${slot}/terminal`, key, command: 'runCommands', args: { commands: [step] }, when: and('terminalFocus', when), keepDefault });
			}
		}));
	}
	return placed;
}

// Conditions that say what the editor or the window can do, not which widget has the keyboard.
const GENERAL = /^(editorTextFocus|editorFocus|textInputFocus|!editorReadonly|foldingEnabled|debuggersAvailable|editorIsOpen|editorHas\w+Provider|editorPartMultipleEditorGroups|!layoutMode|!is\w+Window\w*|!isIOS|isMacNative|openFolderWorkspaceSupport|taskCommandsRegistered|!activeEditorGroupEmpty|!textCompareEditorActive|canNavigate(Back|Forward)|!(accessibilityHelp|accessibleView)IsShown|[\w.]+\.(active|enabled)|quickDiffDecorationCount != '0'|!editorIsOpen|!multipleEditorGroups|activeEditorGroupEmpty|multipleEditorGroups)$/;
const isGeneral = (when: string | undefined) => !when || when.split(' || ').some(part => part.split(' && ').every(term => GENERAL.test(term)));
// The palette and the keyboard path through the window's parts; and what the find widget, the lists and the text fields
// need where an editor rule of ours does not apply.
const STAYS = new Set([
	'workbench.action.showCommands', 'workbench.action.focusNextPart', 'workbench.action.focusPreviousPart', 'workbench.action.closeWindow', 'workbench.action.closeGroup',
	'toggleFindCaseSensitive', 'toggleFindWholeWord', 'toggleFindRegex', 'toggleFindInSelection', 'togglePreserveCase', 'execCopy', 'execCut', 'execPaste',
]);

/**
 * A `-command` rule for each default of VS Code whose key means something else in IDEA, such as Cmd+B for the side bar or
 * every chord of Cmd+K. It also takes the key out of the command's labels. What a widget binds on the key stays.
 */
function removals(platform: Platform, placed: Placed[]): Placed[] {
	const removed = new Map<string, Placed>();
	for (const key of new Set(placed.map(rule => rule.key))) {
		const ours = placed.filter(rule => rule.key === key && !/(^|[^!])terminalFocus/.test(rule.when));
		if (!ours.length || ours.some(rule => rule.keepDefault) || !/[+]|^f\d/.test(key) || key.includes(' ') || types(platform, key)) continue;
		const commands = new Set(ours.map(rule => rule.command));
		for (const theirs of DEFAULTS[platform].filter(rule => rule.key.split(' ')[0] === key)) {
			if (commands.has(theirs.command) || STAYS.has(theirs.command) || theirs.when === 'false') continue;
			const chord = theirs.key !== key;
			if (!chord && !isGeneral(theirs.when)) continue;
			const when = chord ? '' : theirs.when ?? '';
			const slot = `remove/${theirs.command}/${when}/${key}`;
			removed.set(slot, { action: 'remove', platform, slot: `remove/${theirs.command}/${when}`, key, command: `-${theirs.command}`, when, keepDefault: false });
		}
	}
	return [...removed.values()];
}

const PLATFORM_KEY = { mac: 'mac', win: 'win', linux: 'linux' } as const;

/** The rule without the keys that an extra binding takes everywhere the rule holds. */
function withoutHiddenKeys(rule: Keybinding, extra: Keybinding[]): Keybinding {
	if (rule.command.startsWith('-')) return rule;
	const hidden = (platform: Platform) => extra.some(later => later[platform] !== undefined && later[platform] === rule[platform] && `${rule.when} && `.startsWith(`${later.when} && `));
	return { ...rule, ...Object.fromEntries(PLATFORMS.filter(hidden).map(platform => [platform, undefined])) };
}

export function keybindings(shortcuts: Shortcuts): Keybinding[] {
	const extra: Keybinding[] = extraBindings.map(rule => ({ ...rule, when: and(IDEA, rule.when) }));
	const result: { slot: string; rule: Keybinding }[] = [];
	const perPlatform = PLATFORMS.map(platform => {
		const placed = place(shortcuts, platform);
		// What VS Code already does needs no second rule, unless one of ours before it would hide it.
		// Or unless its command has another key of ours, which a label would show instead.
		const needed = placed.filter((rule, position) => placed.slice(0, position).some(other => other.key === rule.key && other.command !== rule.command)
			|| placed.some(other => other.command === rule.command && other.key !== rule.key)
			|| rule.args !== undefined || !DEFAULTS[platform].some(theirs => theirs.key === rule.key && theirs.command === rule.command && (rule.upstream || !theirs.when || theirs.when === rule.when)));
		return [...removals(platform, placed), ...needed];
	});
	const order = new Map<string, number>();
	const rank = (slot: string) => (slot.startsWith('remove/') ? -1 : actions.findIndex(([action]) => action === slot.split('/')[0]));
	for (const rule of perPlatform.flat()) {
		const when = and(IDEA, rule.when);
		const key = PLATFORM_KEY[rule.platform];
		const { slot } = rule;
		const same = result.find(entry => entry.slot === slot && entry.rule.when === when && entry.rule.command === rule.command && !(key in entry.rule));
		if (same) {
			same.rule[key] = rule.key;
		} else {
			result.push({ slot, rule: { command: rule.command, [key]: rule.key, when, ...(rule.args === undefined ? {} : { args: rule.args }) } });
			order.set(slot, rank(rule.slot));
		}
	}
	// Within an action the rules keep the order of mapping.ts.
	const index = (slot: string) => Number(slot.split('/')[1]) || 0;
	// VS Code shows the last key. Put the preferred key (by default IDEA's first) there.
	const position = (slot: string) => Number(slot.split('/')[2]) || 0;
	return result.map((entry, written) => ({ ...entry, written }))
		.sort((a, b) => order.get(a.slot)! - order.get(b.slot)! || (a.slot.startsWith('remove/') ? 0 : index(a.slot) - index(b.slot) || position(b.slot) - position(a.slot)) || a.written - b.written)
		.map(entry => withoutHiddenKeys(entry.rule, extra))
		.filter(rule => PLATFORMS.some(platform => rule[platform]))
		.concat(extra);
}

const matches = (pattern: string, action: string) => new RegExp(`^${pattern.split('*').map(part => part.replace(/[.$+-]/g, '\\$&')).join('.*')}$`).test(action);

export type Status = 'mapped' | 'pending' | 'native' | 'unmapped' | 'unknown';
export function status(action: string): { status: Status; reason?: string } {
	if (action in mapping) return { status: 'mapped' };
	if (action in pending) return { status: 'pending', reason: pending[action].final };
	for (const [reason, patterns] of Object.entries(unmapped)) if (patterns.includes(action)) return { status: 'unmapped', reason };
	if (action in native) return { status: 'native', reason: native[action] };
	for (const [reason, patterns] of Object.entries(unmapped)) if (patterns.some(pattern => matches(pattern, action))) return { status: 'unmapped', reason };
	for (const [pattern, reason] of Object.entries(native)) if (matches(pattern, action)) return { status: 'native', reason };
	return { status: 'unknown' };
}

const START = '<!-- generated by port/tools/generate/idea-keymap/generate.ts -->';
const END = '<!-- end of generated -->';

function readmeLists(shortcuts: Shortcuts): string {
	const keys = (action: string) => {
		const { mac, win } = shortcuts[action];
		return [mac.length ? `macOS \`${mac[0]}\`` : '', win.length ? `Windows and Linux \`${win[0]}\`` : ''].filter(Boolean).join(', ');
	};
	const list = (wanted: Status) => {
		const reasons = new Map<string, string[]>();
		for (const action of Object.keys(shortcuts)) {
			const found = status(action);
			if (found.status === wanted) reasons.set(found.reason!, [...(reasons.get(found.reason!) ?? []), action]);
		}
		return reasons;
	};
	const sections = [...list('unmapped')].map(([reason, names]) => `### ${reason}\n\n${names.map(action => `- \`${action}\`: ${keys(action)}`).join('\n')}`);
	const waiting = Object.entries(pending).map(([action, { final }]) => `- \`${action}\`: ${keys(action)}. To come: ${final}.`);
	return `## Actions Without a Counterpart\n\nThese keys keep what VS Code does with them, unless another action is mapped to the same key.\n\n${sections.join('\n\n')}\n\n## The Commit Window, in Work\n\n${waiting.join('\n')}`;
}

/** The text of both files as they should be. */
export function outputs(): { packageJson: string; readme: string } {
	const shortcuts = JSON.parse(readFileSync(shortcutsFile, 'utf8')) as Shortcuts;
	const manifest = JSON.parse(readFileSync(join(extension, 'package.json'), 'utf8'));
	const rows = keybindings(shortcuts).map(({ command, mac, win, linux, when, args }) => `\t\t\t${JSON.stringify({ command, mac, win, linux, when, args })}`);
	manifest.contributes.keybindings = ['@'];
	const packageJson = `${JSON.stringify(manifest, null, '\t').replace(/\[\s*"@"\s*\]/, () => `[\n${rows.join(',\n')}\n\t\t]`)}\n`;
	const readme = readFileSync(join(extension, 'README.md'), 'utf8');
	const [before, after] = [readme.slice(0, readme.indexOf(START)), readme.slice(readme.indexOf(END))];
	return { packageJson, readme: `${before}${START}\n\n${readmeLists(shortcuts)}\n\n${after}` };
}

if (import.meta.main) {
	const [flag, checkout] = process.argv.slice(2);
	if (flag && (flag !== '--source' || !checkout)) throw new Error('usage: generate.ts [--source <intellij-community checkout>]');
	if (checkout) {
		const rows = Object.entries(readShortcuts(checkout)).map(([action, keys]) => `\t${JSON.stringify(action)}: ${JSON.stringify(keys)}`);
		writeFileSync(shortcutsFile, `{\n${rows.join(',\n')}\n}\n`);
	}
	const { packageJson, readme } = outputs();
	writeFileSync(join(extension, 'package.json'), packageJson);
	writeFileSync(join(extension, 'README.md'), readme);
	const all = Object.keys(JSON.parse(readFileSync(shortcutsFile, 'utf8')));
	const counts = Object.groupBy(all, action => status(action).status);
	console.log(Object.entries(counts).map(([name, names]) => `${names!.length} ${name}`).join(', '), `of ${all.length} actions;`, JSON.parse(packageJson).contributes.keybindings.length, 'rules');
	if (counts.unknown) throw new Error(`not in mapping.ts: ${counts.unknown.join(' ')}`);
}
