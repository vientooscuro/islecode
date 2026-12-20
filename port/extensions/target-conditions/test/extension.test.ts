import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The extension end to end against a fake vscode and a fake rscode.xcode API, with real files in a scratch folder and
// xcodebuild and xcrun replaced by scripts that print the recorded output and write down each call.
const fixtures = join(import.meta.dir, 'fixtures');
const scratch = mkdtempSync(join(tmpdir(), 'target-conditions-test-'));
const project = join(scratch, 'App', 'JourneyApp.xcodeproj');
mkdirSync(join(project, 'xcshareddata', 'xcschemes'), { recursive: true });
copyFileSync(join(fixtures, 'project.pbxproj'), join(project, 'project.pbxproj'));
writeFileSync(join(project, 'xcshareddata', 'xcschemes', 'Beta.xcscheme'), '<Scheme><LaunchAction><BuildableProductRunnable><BuildableReference BuildableIdentifier = "primary" BlueprintIdentifier = "B0000000000000000000000A" BuildableName = "Beta.app" BlueprintName = "Beta" ReferencedContainer = "container:JourneyApp.xcodeproj"></BuildableReference></BuildableProductRunnable></LaunchAction></Scheme>');
const xcconfig = join(scratch, 'App', 'Shared.xcconfig');
writeFileSync(xcconfig, 'SWIFT_VERSION = 5.0\n');
const callsFile = join(scratch, 'calls');
const xcodebuild = join(scratch, 'xcodebuild');
writeFileSync(xcodebuild, `#!/bin/sh
echo "xcodebuild $*" >> '${callsFile}'
configuration=Debug; sdk=iphoneos; previous=
for arg in "$@"; do
  [ "$previous" = -configuration ] && configuration=$arg
  [ "$previous" = -sdk ] && sdk=$arg
  previous=$arg
done
cat '${fixtures}/settings/'$configuration-$sdk.json
`);
const xcrun = join(scratch, 'xcrun');
writeFileSync(xcrun, `#!/bin/sh\necho "xcrun $*" >> '${callsFile}'\necho 'Apple Swift version 6.4.2 (swiftlang-6.4.2.1.9 clang-2100.4.1.1)'\n`);
chmodSync(xcodebuild, 0o755);
chmodSync(xcrun, 0o755);
const calls = () => (existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n') : []);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const ALPHA = '9A5374EDF192C80BD0BDBF31';
const BETA = 'B0000000000000000000000A';
const file = join(scratch, 'App', 'Shared.swift');
const alphaOnly = join(scratch, 'App', 'AlphaOnly.swift');
const tally = join(scratch, 'App', 'Tally.m');
const legacy = join(scratch, 'Legacy', 'Legacy.m');
mkdirSync(join(scratch, 'Legacy'));
writeFileSync(join(scratch, 'Legacy', 'compile_commands.json'), '[]');
const objc = [
	'#import "Tally.h"', // 0
	'#if APP_BETA && LEVEL > 1', // 1
	'int a;', // 2
	'#elif defined(APP_BETA)', // 3
	'int b;', // 4
	'#endif', // 5
	'#ifdef FROM_A_HEADER', // 6
	'int c;', // 7
	'#endif', // 8
	'#if TARGET_OS_SIMULATOR', // 9
	'int d;', // 10
	'#endif', // 11
].join('\n');
const source = [
	'import SwiftUI', // 0
	'#if APP_ALPHA', // 1
	'let name = "Alpha"', // 2
	'#elseif APP_BETA', // 3
	'let name = "Beta"', // 4
	'#else', // 5
	'let name = "Other"', // 6
	'#endif', // 7
	'#if targetEnvironment(simulator)', // 8
	'let simulator = true', // 9
	'#else', // 10
	'let simulator = false', // 11
	'#endif', // 12
].join('\n');

class Memento {
	values = new Map<string, unknown>();
	get(key: string) { return this.values.get(key); }
	async update(key: string, value: unknown) { this.values.set(key, value === undefined ? undefined : JSON.parse(JSON.stringify(value))); }
}

const none = { dispose() {} };
type Listener = (value?: any) => any;
const state = {
	listeners: new Map<string, Listener[]>(),
	commands: new Map<string, Listener>(),
	hover: undefined as any,
	statusItems: [] as any[],
	decorationTypes: [] as any[],
	editors: [] as any[],
	picks: [] as ((items: any[], options: any) => any)[],
	shownPicks: [] as { items: any[]; options: any }[],
	infos: [] as string[],
	config: {} as Record<string, unknown>,
	membership: new Map<string, string[]>(),
	selection: undefined as any,
	selectionCalls: 0,
	clangd: false,
};
const on = (name: string) => (listener: Listener) => {
	state.listeners.set(name, [...(state.listeners.get(name) ?? []), listener]);
	return none;
};
const fire = (name: string, value?: any) => (state.listeners.get(name) ?? []).forEach(listener => listener(value));

const xcodeApi = {
	selection: async ({ ask }: { ask: boolean }) => {
		expect(ask).toBe(false);
		state.selectionCalls++;
		return state.selection;
	},
	targetsForFile: async (path: string, container: string) => {
		expect(container).toBe(project);
		return state.membership.get(path) ?? [];
	},
	observeDestination: (listener: Listener) => (listener(undefined), none),
	tool: (name: string) => (name === 'xcodebuild' ? xcodebuild : name === 'xcrun' ? xcrun : name),
};

class Range {
	start: any;
	end: any;
	constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number) {
		this.start = { line: startLine, character: startCharacter };
		this.end = { line: endLine, character: endCharacter };
	}
}

mock.module('vscode', () => ({
	Range,
	Hover: class { constructor(readonly contents: any, readonly range: any) {} },
	MarkdownString: class { supportThemeIcons = false; constructor(readonly value: string, readonly supportHtml?: boolean) {} },
	StatusBarAlignment: { Left: 1, Right: 2 },
	QuickPickItemKind: { Separator: -1, Default: 0 },
	Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath, toString: () => `file://${fsPath}` }) },
	extensions: {
		getExtension: (id: string) => {
			if (id === 'rscode.xcode') return { isActive: true, exports: xcodeApi, activate: async () => xcodeApi };
			return id === 'llvm-vs-code-extensions.vscode-clangd' && state.clangd ? { isActive: false } : undefined;
		},
	},
	commands: { registerCommand: (id: string, handler: Listener) => (state.commands.set(id, handler), none), executeCommand: async () => undefined },
	languages: { registerHoverProvider: (_selector: unknown, provider: any) => ((state.hover = provider), none) },
	window: {
		get visibleTextEditors() { return state.editors; },
		get activeTextEditor() { return state.editors[0]; },
		createTextEditorDecorationType: (options: any) => {
			const type = { options, disposed: false, dispose() { type.disposed = true; } };
			state.decorationTypes.push(type);
			return type;
		},
		createStatusBarItem: (id: string) => {
			const item = { id, text: '', tooltip: '', visible: false, show() { item.visible = true; }, hide() { item.visible = false; }, dispose() {} };
			state.statusItems.push(item);
			return item;
		},
		showQuickPick: async (items: any[], options: any) => {
			state.shownPicks.push({ items, options });
			return state.picks.shift()?.(items, options);
		},
		showInformationMessage: async (text: string) => void state.infos.push(text),
		onDidChangeVisibleTextEditors: on('visible'),
		onDidChangeActiveTextEditor: on('active'),
		onDidChangeWindowState: on('window'),
	},
	workspace: {
		getWorkspaceFolder: () => ({ uri: { fsPath: scratch } }),
		getConfiguration: (section: string) => ({ get: (name: string, fallback?: unknown) => state.config[`${section}.${name}`] ?? fallback }),
		findFiles: async (glob: string) => {
			if (glob.includes('xcconfig')) return [{ fsPath: xcconfig }];
			return [{ fsPath: join(project, 'project.pbxproj') }, { fsPath: join(project, 'project.xcworkspace', 'contents.xcworkspacedata') }];
		},
		createFileSystemWatcher: () => ({ onDidChange: on('fileChange'), onDidCreate: on('fileCreate'), onDidDelete: on('fileDelete'), dispose() {} }),
		onDidChangeTextDocument: on('change'),
		onDidCloseTextDocument: on('close'),
		onDidChangeConfiguration: on('configuration'),
	},
}));

function editor(path: string, text: string, languageId = 'swift') {
	const document = {
		uri: { scheme: 'file', fsPath: path, toString: () => `file://${path}` },
		languageId,
		version: 1,
		text,
		getText: () => document.text,
		get lineCount() { return document.text.split('\n').length; },
	};
	const value = { document, decorations: [] as { type: any; lines: [number, number][] }[], setDecorations(type: any, ranges: any[]) { value.decorations.push({ type, lines: ranges.map(range => [range.start.line, range.end.line]) }); } };
	return value;
}
const lastLines = (value: any) => value.decorations.at(-1)?.lines;

async function until(check: () => boolean, what: string) {
	for (let tries = 0; tries < 400; tries++) {
		if (check()) return;
		await Bun.sleep(5);
	}
	throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(calls().map(line => line.replace(/.*-configuration /, "")))}`);
}

// Both configurations read and kept: nothing more runs in the background.
const settled = (workspaceState: Memento) => until(() => Object.keys((workspaceState.get('rscode.targetConditions.settings') as object) ?? {}).length === 2, 'both configurations');

const extension = require('../extension.js');
let context: { workspaceState: Memento; subscriptions: { dispose(): void }[] };

function activate(workspaceState = new Memento()) {
	for (const subscription of context?.subscriptions ?? []) subscription.dispose();
	state.listeners.clear();
	state.statusItems = [];
	context = { workspaceState, subscriptions: [] };
	extension.activate(context);
	return context;
}

beforeEach(() => {
	rmSync(callsFile, { force: true });
	state.membership = new Map([[file, [`${project}:${ALPHA}`, `${project}:${BETA}`]], [alphaOnly, [`${project}:${ALPHA}`]], [tally, [`${project}:${ALPHA}`, `${project}:${BETA}`]], [legacy, [`${project}:${BETA}`]]]);
	state.clangd = false;
	state.selection = { container: { kind: 'project', path: project }, scheme: 'Beta', configuration: 'Debug', destination: { type: 'iOSSimulator', id: 'SIM-1' }, root: scratch };
	state.editors = [editor(file, source)];
	state.picks = [];
	state.shownPicks = [];
	state.infos = [];
	state.config = {};
	state.selectionCalls = 0;
});

describe('activation with the Xcode extension', () => {
	test('follows the scheme\'s application target and dims the branches it does not compile', async () => {
		activate();
		const [shared] = state.editors;
		await until(() => lastLines(shared)?.length === 3, 'decorations');
		// Beta on a simulator: the APP_ALPHA branch, the #else of the target branch and the device branch are inactive.
		expect(lastLines(shared)).toEqual([[2, 2], [6, 6], [11, 11]]);
		expect(state.decorationTypes.at(-1).options).toEqual({ isWholeLine: true, opacity: '0.55' });
		const status = state.statusItems[0];
		expect(status.visible).toBe(true);
		expect(status.text).toBe('Conditions: Beta · Debug');
		await until(() => calls().length >= 3, 'the other configuration');
		expect(calls()[0]).toBe(`xcodebuild -showBuildSettings -json -project ${project} -alltargets -configuration Debug -sdk iphonesimulator`);
		expect(calls().slice(1).sort()).toEqual([
			'xcrun swift --version',
			`xcodebuild -showBuildSettings -json -project ${project} -alltargets -configuration Release -sdk iphonesimulator`,
		].sort());
		expect(state.selectionCalls).toBe(1);
	});

	test('the settings come from workspace state in the next window, without xcodebuild', async () => {
		const first = activate();
		await settled(first.workspaceState);
		rmSync(callsFile, { force: true });
		state.editors = [editor(file, source)];
		activate(first.workspaceState);
		await until(() => lastLines(state.editors[0])?.length === 3, 'decorations');
		await Bun.sleep(50);
		expect(calls()).toEqual([]);
	});

	test('a device destination dims the simulator branch instead', async () => {
		state.selection.destination = { type: 'iOSDevice', id: 'PHONE-1' };
		activate();
		await until(() => lastLines(state.editors[0])?.length === 3, 'decorations');
		expect(lastLines(state.editors[0])).toEqual([[2, 2], [6, 6], [9, 9]]);
	});

	test('without a chosen scheme and destination: the first container, simulator branches stay lit', async () => {
		state.selection = undefined;
		activate();
		await until(() => (lastLines(state.editors[0])?.length ?? 0) >= 1, 'decorations');
		await until(() => calls().length >= 3, 'all runs');
		await Bun.sleep(20);
		// No scheme: the first application target that compiles the file, Alpha, on its device SDK.
		expect(lastLines(state.editors[0])).toEqual([[4, 4], [6, 6]]);
		expect(calls()[0]).toBe(`xcodebuild -showBuildSettings -json -project ${project} -alltargets -configuration Debug`);
	});
});

describe('the status bar choice', () => {
	test('a picked target and configuration are kept per workspace and survive a new window', async () => {
		const first = activate();
		await until(() => lastLines(state.editors[0])?.length === 3, 'decorations');
		state.picks.push(items => items.find(item => item.target === 'Alpha'));
		state.picks.push(items => items.find(item => item.label === 'Release'));
		await state.commands.get('rscode.targetConditions.select')!();
		expect(state.shownPicks[0].items.map((item: any) => item.label)).toEqual(['$(sync) Follow Scheme', 'Application Targets', '$(device-mobile) Alpha', '$(device-mobile) Beta', 'Other Targets', '$(symbol-module) JourneyAppTests']);
		expect(first.workspaceState.get('rscode.targetConditions.choice')).toEqual({ [project]: { target: 'Alpha', configuration: 'Release' } });
		await until(() => state.statusItems[0].text === 'Conditions: Alpha · Release', 'the new status');
		await until(() => JSON.stringify(lastLines(state.editors[0])) === JSON.stringify([[4, 4], [6, 6], [11, 11]]), 'Alpha\'s decorations');

		state.editors = [editor(file, source)];
		activate(first.workspaceState);
		await until(() => state.statusItems[0].text === 'Conditions: Alpha · Release', 'the kept choice');
		expect(state.shownPicks.length).toBe(2);
	});

	test('Follow Scheme forgets the choice', async () => {
		const workspaceState = new Memento();
		await workspaceState.update('rscode.targetConditions.choice', { [project]: { target: 'Alpha', configuration: 'Release' } });
		activate(workspaceState);
		await until(() => state.statusItems[0].text === 'Conditions: Alpha · Release', 'the stored choice');
		state.picks.push(items => items[0]);
		await state.commands.get('rscode.targetConditions.select')!();
		expect(workspaceState.get('rscode.targetConditions.choice')).toEqual({});
		await until(() => state.statusItems[0].text === 'Conditions: Beta · Debug', 'the scheme\'s target');
	});
});

describe('editing', () => {
	test('decorations follow an edit after 150 ms, and the same ranges are not sent again', async () => {
		const { workspaceState } = activate();
		const [shared] = state.editors;
		await settled(workspaceState);
		await until(() => lastLines(shared)?.length === 3, 'decorations');
		await Bun.sleep(20);
		const sent = shared.decorations.length;
		shared.document.text = source.replace('#if APP_ALPHA', '#if APP_BETA');
		shared.document.version = 2;
		fire('change', { document: shared.document });
		await Bun.sleep(60);
		expect(shared.decorations.length).toBe(sent);
		await until(() => shared.decorations.length === sent + 1, 'the debounced render');
		expect(lastLines(shared)).toEqual([[4, 4], [6, 6], [11, 11]]);
		shared.document.text += '\n// a comment';
		shared.document.version = 3;
		fire('change', { document: shared.document });
		await Bun.sleep(250);
		expect(shared.decorations.length).toBe(sent + 1);
	});

	test('an editor that becomes visible is decorated, one that is not Swift or C is left alone', async () => {
		await settled(activate().workspaceState);
		await until(() => lastLines(state.editors[0])?.length === 3, 'decorations');
		const markdown = editor(join(scratch, 'README.md'), '#if APP_ALPHA\nx\n#endif', 'markdown');
		const second = editor(file, source);
		state.editors = [state.editors[0], second, markdown];
		fire('visible');
		await until(() => lastLines(second)?.length === 3, 'the second editor');
		expect(lastLines(second)).toEqual([[2, 2], [6, 6], [11, 11]]);
		expect(lastLines(markdown)).toEqual([]);
	});

	test('turning the setting off clears the decorations', async () => {
		activate();
		await until(() => lastLines(state.editors[0])?.length === 3, 'decorations');
		state.config['rscode.targetConditions.enabled'] = false;
		fire('configuration', { affectsConfiguration: (section: string) => section === 'rscode.targetConditions' });
		expect(lastLines(state.editors[0])).toEqual([]);
	});
});

describe('a file the chosen target does not compile', () => {
	test('nothing is dimmed and the hover says so', async () => {
		state.editors = [editor(alphaOnly, source)];
		await settled(activate().workspaceState);
		await until(() => state.statusItems[0].visible && !state.statusItems[0].text.includes('loading'), 'the status');
		expect(lastLines(state.editors[0]) ?? []).toEqual([]);
		const hover = await state.hover.provideHover(state.editors[0].document, { line: 1, character: 2 });
		expect(hover.contents.value).toContain('This file is not in Beta, so nothing is dimmed\\. It is in Alpha\\.');
		expect(hover.contents.value).toContain('$(circle-slash) Beta (chosen): this file is not in the target');
		expect(hover.contents.value).toContain('$(check) Alpha: takes it');
	});
});

describe('hover and commands', () => {
	test('the hover of a directive names the targets taking its branch; other lines have none', async () => {
		activate();
		await until(() => lastLines(state.editors[0])?.length === 3, 'decorations');
		const hover = await state.hover.provideHover(state.editors[0].document, { line: 3, character: 0 });
		expect(hover.contents.supportThemeIcons).toBe(true);
		expect(hover.contents.value).toBe([
			'**Target Conditions** (Beta · Debug · iOS Simulator)',
			'',
			'Application targets taking this `#elseif` branch:',
			'',
			'- $(check) Beta (chosen): takes it',
			'- $(close) Alpha: skips it',
		].join('\n'));
		expect(hover.range.start.line).toBe(3);
		expect(await state.hover.provideHover(state.editors[0].document, { line: 2, character: 0 })).toBeUndefined();
		expect(await state.hover.provideHover(state.editors[0].document, { line: 7, character: 0 })).toBeUndefined();
	});

	test('Show Active Compilation Conditions lists the chosen target\'s conditions and platform', async () => {
		activate();
		await until(() => lastLines(state.editors[0])?.length === 3, 'decorations');
		state.picks.push(() => undefined);
		await state.commands.get('rscode.targetConditions.showConditions')!();
		const { items, options } = state.shownPicks[0];
		expect(options.title).toBe('Active Compilation Conditions: Beta · Debug · iOS Simulator');
		expect(items.map((item: any) => item.label)).toEqual([
			'Swift', 'DEBUG', 'APP_BETA', 'FEATURE_Y',
			'Objective-C', 'DEBUG', 'APP_BETA',
			'Platform', 'os(iOS)', 'arch(arm64)', 'targetEnvironment(simulator): true', 'targetEnvironment(macCatalyst): false', 'Swift language mode 5, compiler 6.4.2',
		]);
	});

	test('a changed xcconfig runs xcodebuild again; Reload Build Settings does too', async () => {
		const { workspaceState } = activate();
		await settled(workspaceState);
		const stamps = () => Object.values((workspaceState.get('rscode.targetConditions.settings') as Record<string, { stamp: string }>) ?? {}).map(entry => entry.stamp);
		const [before] = stamps();
		const later = new Date(Date.now() + 60000);
		utimesSync(xcconfig, later, later);
		fire('fileChange', { fsPath: xcconfig });
		await until(() => stamps().length === 2 && stamps().every(stamp => stamp !== before), 'both configurations read again');
		expect(calls().filter(line => line.startsWith('xcodebuild')).length).toBe(4);
		await state.commands.get('rscode.targetConditions.refresh')!();
		await until(() => calls().filter(line => line.startsWith('xcodebuild')).length === 6, 'the reload');
		await settled(workspaceState);
		expect(state.selectionCalls).toBe(2);
	});
});

describe('Objective-C', () => {
	test('GCC_PREPROCESSOR_DEFINITIONS and TargetConditionals.h decide; a macro from a header does not', async () => {
		state.editors = [editor(tally, objc, 'objective-c')];
		await settled(activate().workspaceState);
		await until(() => lastLines(state.editors[0])?.length === 1, 'decorations');
		// Beta has no LEVEL, which Alpha defines: LEVEL > 1 is 0 > 1. FROM_A_HEADER is unknown, the simulator branch is taken.
		expect(lastLines(state.editors[0])).toEqual([[2, 2]]);
	});

	test('a file clangd serves, from a compilation database, is left to clangd', async () => {
		state.clangd = true;
		state.editors = [editor(legacy, objc, 'objective-c')];
		await settled(activate().workspaceState);
		await until(() => state.statusItems[0].visible && !state.statusItems[0].text.includes('loading'), 'the status');
		await Bun.sleep(20);
		expect(lastLines(state.editors[0]) ?? []).toEqual([]);
		const hover = await state.hover.provideHover(state.editors[0].document, { line: 1, character: 0 });
		expect(hover.contents.value).toContain('clangd dims the inactive regions of this file, from compile\\_commands\\.json, so Target Conditions leaves it alone\\.');
	});

	test('without the clangd extension the same file is dimmed here', async () => {
		state.editors = [editor(legacy, objc, 'objective-c')];
		await settled(activate().workspaceState);
		await until(() => lastLines(state.editors[0])?.length === 1, 'decorations');
	});
});
