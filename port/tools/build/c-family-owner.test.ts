import { expect, jest, test } from 'bun:test';
import { posix } from 'node:path';

const { attach, nearestMarker, ownerOf, start } = require('./c-family-owner.js');

const tree = (...paths: string[]) => {
	const all = new Set(paths);
	return { all, exists: (path: string) => all.has(path), list: (dir: string) => [...all].filter(path => posix.dirname(path) === dir).map(path => posix.basename(path)) };
};
const marker = (paths: string[]) => nearestMarker('/w/a/b', '/w', tree(...paths), new Map());

test('the nearest marker up to the workspace folder decides', () => {
	expect(marker([])).toBeUndefined();
	for (const name of ['compile_commands.json', 'build/compile_commands.json', 'out/compile_commands.json', 'compile_flags.txt']) {
		expect(marker([`/w/${name}`])).toBe('flags');
	}
	for (const name of ['Package.swift', 'buildServer.json', '.bsp/xcode.json']) {
		expect(marker([`/w/${name}`])).toBe('project');
	}
	expect(marker(['/w/.clangd'])).toBe('clangd');
	expect(marker(['/w/Package.swift', '/w/a/compile_flags.txt'])).toBe('flags');
	expect(marker(['/w/compile_commands.json', '/w/a/b/Package.swift'])).toBe('project');
	// An Xcode project counts through its build server only, and a .bsp folder through a .json file in it.
	expect(marker(['/w/App.xcodeproj', '/w/.bsp/readme'])).toBeUndefined();
	// Nothing above the workspace folder counts, and nothing at all outside one.
	expect(marker(['/Package.swift'])).toBeUndefined();
	expect(nearestMarker('/w/a', undefined, tree('/w/a/Package.swift'), new Map())).toBeUndefined();
});

test('in one folder a compilation database wins over a project, a project over .clangd', () => {
	expect(marker(['/w/Package.swift', '/w/compile_commands.json'])).toBe('flags');
	expect(marker(['/w/buildServer.json', '/w/compile_flags.txt'])).toBe('flags');
	expect(marker(['/w/Package.swift', '/w/.clangd'])).toBe('project');
});

test('a folder is looked up once', () => {
	let calls = 0;
	const files = tree('/w/Package.swift');
	const fs = { ...files, exists: (path: string) => (calls++, files.exists(path)) };
	const cache = new Map();
	nearestMarker('/w/a/b', '/w', fs, cache);
	const first = calls;
	nearestMarker('/w/a/b', '/w', fs, cache);
	nearestMarker('/w/a', '/w', fs, cache);
	expect(calls).toBe(first);
});

test('settings decide before the marker, and a disabled server leaves its files to the other', () => {
	const on = { clangd: true, sourcekit: ['c', 'objective-c'], clangdExplicit: false, sourcekitExplicit: false };
	expect([undefined, 'clangd', 'flags', 'project'].map(marker => ownerOf('c', marker, on))).toEqual(['clangd', 'clangd', 'clangd', 'sourcekit']);
	expect(ownerOf('cuda-cpp', 'project', on)).toBe('clangd');
	expect(ownerOf('c', 'project', { ...on, sourcekit: [] })).toBe('clangd');
	expect([undefined, 'flags', 'project'].map(marker => ownerOf('c', marker, { ...on, clangd: false }))).toEqual(['sourcekit', 'sourcekit', 'sourcekit']);
	expect(ownerOf('c', 'flags', { ...on, clangd: false, sourcekit: [] })).toBeUndefined();
	expect(ownerOf('c', 'project', { ...on, clangdExplicit: true })).toBe('clangd');
	// sourcekit-lsp has no client in a folder swift-vscode does not recognize.
	expect([undefined, 'clangd', 'flags', 'project'].map(marker => ownerOf('c', marker, { ...on, sourcekitExplicit: true }))).toEqual(['clangd', 'clangd', 'sourcekit', 'sourcekit']);
	expect(['flags', 'project'].map(marker => ownerOf('c', marker, { ...on, clangdExplicit: true, sourcekitExplicit: true }))).toEqual(['clangd', 'sourcekit']);
});

const clangdId = 'llvm-vs-code-extensions.vscode-clangd', swiftId = 'swiftlang.swift-vscode';

/** Both extensions over one fake `vscode`. A client logs the documents it opens and closes as a language client does. */
function window(files: ReturnType<typeof tree>, { extensions = [clangdId, swiftId], values = {} as Record<string, unknown> } = {}) {
	const emitter = () => { const set = new Set<any>(); return { fire: (e?: unknown) => [...set].forEach(l => l(e)), event: (l: any) => (set.add(l), { dispose: () => set.delete(l) }) }; };
	const on = { open: emitter(), close: emitter(), config: emitter(), folders: emitter(), editor: emitter(), extensions: emitter(), create: emitter(), remove: emitter() };
	const commands: string[] = [], activated: string[] = [], providers = new Set<any>(), docs: any[] = [], log: string[] = [];
	const defaults: Record<string, unknown> = { 'clangd.enable': true, 'swift.sourcekit-lsp.disable': false, 'swift.sourcekit-lsp.supported-languages': ['swift', 'c', 'objective-c'], 'sourcekit-lsp.support-c-cpp': 'cpptools-inactive' };
	const isSwiftActive = { value: true }, legends: any[] = [], definitions: any[] = [];
	const api = {
		RelativePattern: class { constructor(public base: any, public pattern: string) { } },
		Uri: { file: (path: string) => ({ scheme: 'file', fsPath: path }) },
		commands: { executeCommand: async (id: string) => { commands.push(id); } },
		extensions: { onDidChange: on.extensions.event, getExtension: (id: string) => extensions.includes(id) ? { get isActive() { return isSwiftActive.value; }, activate: async () => { activated.push(id); } } : undefined },
		window: { activeTextEditor: undefined as any, visibleTextEditors: [] as any[], onDidChangeActiveTextEditor: on.editor.event },
		workspace: {
			textDocuments: docs, onDidOpenTextDocument: on.open.event, onDidCloseTextDocument: on.close.event, onDidChangeConfiguration: on.config.event, onDidChangeWorkspaceFolders: on.folders.event,
			getWorkspaceFolder: (uri: any) => uri.fsPath.startsWith('/w/') ? { uri: { fsPath: '/w' } } : undefined,
			getConfiguration: (section: string) => ({ get: (key: string) => values[`${section}.${key}`] ?? defaults[`${section}.${key}`], inspect: (key: string) => ({ globalValue: values[`${section}.${key}`] }) }),
			createFileSystemWatcher: () => ({ onDidCreate: on.create.event, onDidDelete: on.remove.event }),
		},
		languages: {
			match: (selector: any[], doc: any) => selector.some(f => f.language === doc.languageId && f.scheme === doc.uri.scheme) ? 10 : 0,
			registerDocumentSemanticTokensProvider: (_selector: any, provider: string, legend: any) => { legends.push([provider, legend.tokenTypes[2]]); return { dispose() { } }; },
			registerDefinitionProvider: (_selector: any, provider: any) => { definitions.push(provider); return { dispose() { } }; },
			registerTypeDefinitionProvider: (_selector: any, provider: any) => { definitions.push(provider); return { dispose() { } }; },
			registerHoverProvider: (selector: any, provider: string) => { const entry = { selector, provider }; providers.add(entry); return { dispose: () => providers.delete(entry) }; },
		},
	};
	const shared = {};
	const client = (side: string, languages: string[]) => {
		const vscode = attach(api, side, shared, files);
		const selector = languages.map(language => ({ scheme: 'file', language }));
		vscode.workspace.onDidOpenTextDocument((doc: any) => vscode.languages.match(selector, doc) && log.push(`${side} open ${doc.uri.fsPath}`));
		vscode.workspace.onDidCloseTextDocument((doc: any) => vscode.languages.match(selector, doc) && log.push(`${side} close ${doc.uri.fsPath}`));
		vscode.window.onDidChangeActiveTextEditor((editor: any) => log.push(`${side} focus ${editor.document.uri.fsPath}`));
		vscode.languages.registerHoverProvider(selector, side);
		return vscode;
	};
	client('clangd', ['c', 'objective-c']);
	client('sourcekit', ['swift', 'c', 'objective-c']);
	start(shared);
	const doc = (path: string, languageId: string) => ({ uri: { scheme: 'file', fsPath: path }, languageId });
	return {
		api, on, values, commands, activated, log, isSwiftActive, shared, legends, definitions, client: (side: string) => attach(api, side, shared, files),
		open(path: string, languageId = 'c') { const d = doc(path, languageId); docs.push(d); api.window.activeTextEditor = { document: d }; api.window.visibleTextEditors = [api.window.activeTextEditor]; on.open.fire(d); return d; },
		close(d: any) { docs.splice(docs.indexOf(d), 1); on.close.fire(d); },
		/** The sides whose hover provider is registered for a file of `dir` in `language`. */
		hovers: (dir: string, language = 'c') => [...providers].filter(p => p.selector.some((f: any) => f.language === language && (!f.pattern || f.pattern.base.fsPath === dir))).map(p => p.provider),
		async marker(path: string, present: boolean) { present ? files.all.add(path) : files.all.delete(path); on[present ? 'create' : 'remove'].fire({ fsPath: path }); await Promise.resolve(); },
	};
}

test('one client opens a document, and only its providers are registered for the folder', () => {
	const w = window(tree('/w/pkg/Package.swift'));
	w.open('/w/pkg/a.c');
	w.open('/w/b.c');
	w.open('/outside/c.c');
	w.open('/w/b.swift', 'swift');
	expect(w.log).toEqual(['sourcekit open /w/pkg/a.c', 'clangd open /w/b.c', 'clangd open /outside/c.c', 'sourcekit open /w/b.swift']);
	expect([w.hovers('/w/pkg'), w.hovers('/w'), w.hovers('/outside'), w.hovers('/w', 'swift')]).toEqual([['sourcekit'], ['clangd'], ['clangd'], ['sourcekit']]);
});

test('a marker that appears or goes moves the open documents: closed on one side, then opened on the other', async () => {
	const w = window(tree());
	w.open('/w/app/a.c');
	w.log.length = 0;
	await w.marker('/w/buildServer.json', true);
	expect(w.log).toEqual(['clangd close /w/app/a.c', 'sourcekit open /w/app/a.c', 'sourcekit focus /w/app/a.c']);
	expect(w.hovers('/w/app')).toEqual(['sourcekit']);
	w.log.length = 0;
	await w.marker('/w/buildServer.json', false);
	expect(w.log).toEqual(['sourcekit close /w/app/a.c', 'clangd open /w/app/a.c']);
	expect(w.hovers('/w/app')).toEqual(['clangd']);
	w.log.length = 0;
	await w.marker('/w/other/Package.swift', true);
	expect(w.log).toEqual([]);
});

test('the first marker of a folder focuses the open Swift file, for swift-vscode to add the folder', async () => {
	const w = window(tree());
	w.open('/w/app/a.swift', 'swift');
	w.log.length = 0;
	await w.marker('/w/other/Package.swift', true);
	expect(w.log).toEqual([]);
	await w.marker('/w/buildServer.json', true);
	expect(w.log).toEqual(['sourcekit focus /w/app/a.swift']);
});

test("sourcekit-lsp's C-family tokens are read with its own legend, not the clangd one it registers", () => {
	const w = window(tree('/w/Package.swift'));
	w.open('/w/a.m', 'objective-c');
	const clangd = { tokenTypes: ['variable', 'variable', 'parameter'], tokenModifiers: [] };
	const own = { tokenTypes: ['namespace', 'type', 'other'], tokenModifiers: [] };
	const selector = [{ language: 'objective-c' }];
	w.client('sourcekit').languages.registerDocumentSemanticTokensProvider(selector, 'c family', clangd);
	w.client('sourcekit').languages.registerDocumentSemanticTokensProvider([{ language: 'swift' }], 'swift', own);
	w.client('clangd').languages.registerDocumentSemanticTokensProvider([{ language: 'json' }], 'clangd', clangd);
	expect(w.legends).toEqual([['c family', 'class'], ['swift', 'other'], ['clangd', 'parameter']]);
});

test('sourcekit-lsp gets one definition or type definition request at a time', async () => {
	const w = window(tree('/w/Package.swift'));
	const log: string[] = [], ends: ((error?: Error) => void)[] = [];
	const ask = (name: string) => () => new Promise((resolve, reject) => { log.push(name); ends.push(error => error ? reject(error) : resolve(name)); });
	const { languages } = w.client('sourcekit');
	languages.registerDefinitionProvider([{ language: 'swift' }], { provideDefinition: ask('definition') });
	languages.registerTypeDefinitionProvider([{ language: 'swift' }], { provideTypeDefinition: ask('type') });
	const [definition, type] = w.definitions;
	const token = { isCancellationRequested: false }, cancelled = { isCancellationRequested: false };
	const answers = [definition.provideDefinition({}, {}, token), type.provideTypeDefinition({}, {}, token), definition.provideDefinition({}, {}, cancelled), definition.provideDefinition({}, {}, token)];
	const failure = answers[0].catch((error: Error) => error.message);
	await Bun.sleep(0);
	expect(log).toEqual(['definition']);
	cancelled.isCancellationRequested = true;
	// A failed request does not hold up the next one, and a cancelled one is never sent.
	ends.shift()!(new Error('no AST'));
	await Bun.sleep(0);
	expect(log).toEqual(['definition', 'type']);
	ends.shift()!();
	await Bun.sleep(0);
	expect(log).toEqual(['definition', 'type', 'definition']);
	ends.shift()!();
	expect([await failure, ...await Promise.all(answers.slice(1))]).toEqual(['no AST', 'type', undefined, 'definition']);

	const provider = { provideDefinition: ask('clangd') };
	w.client('clangd').languages.registerDefinitionProvider([{ language: 'json' }], provider);
	expect(w.definitions.at(-1)).toBe(provider);
});

test('clangd starts with its first document and stops when the last one moves to sourcekit-lsp', async () => {
	const w = window(tree('/w/Package.swift'));
	w.open('/w/a.c');
	expect(w.commands).toEqual([]);
	await w.marker('/w/compile_flags.txt', true);
	expect(w.commands).toEqual(['clangd.activate']);
	w.open('/w/b.c');
	expect(w.commands).toEqual(['clangd.activate']);
	await w.marker('/w/compile_flags.txt', false);
	expect(w.commands).toEqual(['clangd.activate', 'clangd.shutdown']);
});

test('clangd stops a minute after its last document closes, not when the next one opens', () => {
	jest.useFakeTimers();
	try {
		const w = window(tree());
		const first = w.open('/w/a.c');
		w.close(first);
		jest.advanceTimersByTime(59_000);
		const second = w.open('/w/b.c');
		jest.advanceTimersByTime(120_000);
		expect(w.commands).toEqual(['clangd.activate']);
		w.close(second);
		jest.advanceTimersByTime(59_000);
		expect(w.commands).toEqual(['clangd.activate']);
		jest.advanceTimersByTime(1_000);
		expect(w.commands).toEqual(['clangd.activate', 'clangd.shutdown']);
		w.open('/w/a.c');
		expect(w.commands).toEqual(['clangd.activate', 'clangd.shutdown', 'clangd.activate']);
	} finally {
		jest.useRealTimers();
	}
});

test('swift-vscode is activated for a document it owns, after the code that opened it', async () => {
	const w = window(tree('/w/pkg/Package.swift'));
	w.isSwiftActive.value = false;
	w.open('/w/b.c');
	expect(w.activated).toEqual([]);
	w.open('/w/pkg/a.c');
	// Its bundle attaches to the state that is being built when the first document is already open.
	expect(w.activated).toEqual([]);
	await Promise.resolve();
	expect(w.activated).toEqual([swiftId]);
});

test('a setting or an extension switched off hands its documents over', () => {
	const w = window(tree('/w/Package.swift'));
	w.open('/w/a.c');
	w.log.length = 0;
	w.values['swift.sourcekit-lsp.disable'] = true;
	w.on.config.fire({ affectsConfiguration: (name: string) => 'swift.sourcekit-lsp.disable'.startsWith(name) });
	expect(w.log).toEqual(['sourcekit close /w/a.c', 'clangd open /w/a.c']);
	const alone = window(tree('/w/Package.swift'), { extensions: [clangdId] });
	alone.open('/w/a.c');
	expect(alone.log).toEqual(['clangd open /w/a.c']);
});
