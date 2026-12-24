// One language server for a C, C++ or Objective-C file on macOS: clangd or sourcekit-lsp (port/notes.md, "Built-in
// extensions of the port"). port/tools/build/fetch-builtin-extensions copies this file into swift-vscode and
// vscode-clangd and makes both bundles take their `vscode` from `attach`. The two share one state, so they cannot disagree.
'use strict';

const fs = require('node:fs');
const { dirname, join } = require('node:path');
const { withOneRestart } = require('./swift-restart.js');

const CLANGD = 'llvm-vs-code-extensions.vscode-clangd';
const SWIFT = 'swiftlang.swift-vscode';
const LANGUAGES = new Set(['c', 'cpp', 'cuda-cpp', 'objective-c', 'objective-cpp']);
const FLAGS = ['compile_commands.json', 'build/compile_commands.json', 'out/compile_commands.json', 'compile_flags.txt'];
const PROJECT = ['Package.swift', 'buildServer.json'];
// `build`, `out` and `.bsp`: removing a folder reports the folder only.
const WATCHED = '**/{compile_commands.json,compile_flags.txt,.clangd,Package.swift,buildServer.json,build,out,.bsp,.bsp/*.json}';
// Closing one C file and opening the next must not restart clangd.
const IDLE_MS = 60_000;

// sourcekit-lsp (Xcode 27.3) registers its clangd's token legend for the C family and answers with tokens it already
// translated to its own, so a class was drawn as a parameter. This is its own, from its `initialize` result.
const SOURCEKIT_LEGEND = {
	tokenTypes: 'namespace type class enum interface struct typeParameter parameter variable property enumMember event function method macro keyword modifier comment string number regexp operator decorator bracket label concept unknown identifier'.split(' '),
	tokenModifiers: 'declaration definition readonly static deprecated abstract async modification documentation defaultLibrary deduced virtual dependentName usedAsMutableReference usedAsMutablePointer constructorOrDestructor userDefined functionScope classScope fileScope globalScope parameterLabel'.split(' '),
};
/** clangd's legend starts with `variable`, sourcekit-lsp's with `namespace`. */
const tokenLegend = legend => legend?.tokenTypes[0] === 'variable' ? SOURCEKIT_LEGEND : legend;

const disk = {
	exists: path => fs.existsSync(path),
	list: dir => { try { return fs.readdirSync(dir); } catch { return []; } },
};

/**
 * The marker nearest to `dir`, up to the workspace folder `root`: `flags` (a compilation database), `project` (one
 * sourcekit-lsp knows the build settings of) or `clangd` (its settings file). In one folder flags win: SwiftPM and Xcode
 * never write them, so someone made them for clangd. `.clangd` comes last: sourcekit-lsp's own clangd reads it too, and
 * without flags clangd reports false errors in a package. An Xcode project counts through its build server only.
 */
function nearestMarker(dir, root, files, cache) {
	if (root === undefined) {
		return undefined;
	}
	if (cache.has(dir)) {
		return cache.get(dir);
	}
	const has = name => files.exists(join(dir, name));
	const parent = dirname(dir);
	const marker = FLAGS.some(has) ? 'flags'
		: PROJECT.some(has) || files.list(join(dir, '.bsp')).some(name => name.endsWith('.json')) ? 'project'
			: has('.clangd') ? 'clangd'
				: dir === root || parent === dir ? undefined : nearestMarker(parent, root, files, cache);
	cache.set(dir, marker);
	return marker;
}

/** The server of a file, from its language, its marker and the settings: `clangd`, `sourcekit` or none. */
function ownerOf(language, marker, settings) {
	const sourcekit = settings.sourcekit.includes(language);
	if (!settings.clangd || !sourcekit) {
		return settings.clangd ? 'clangd' : sourcekit ? 'sourcekit' : undefined;
	}
	// A value the user set for one of the two is a choice of that server.
	if (settings.clangdExplicit !== settings.sourcekitExplicit) {
		return settings.sourcekitExplicit && (marker === 'flags' || marker === 'project') ? 'sourcekit' : 'clangd';
	}
	return marker === 'project' ? 'sourcekit' : 'clangd';
}

const isExplicit = (configuration, key) => {
	const { globalValue, workspaceValue, workspaceFolderValue } = configuration.inspect(key) ?? {};
	return [globalValue, workspaceValue, workspaceFolderValue].some(value => value !== undefined);
};

function readSettings(vscode) {
	const clangd = vscode.workspace.getConfiguration('clangd');
	const lsp = vscode.workspace.getConfiguration('swift.sourcekit-lsp');
	const cFamily = vscode.workspace.getConfiguration('sourcekit-lsp').get('support-c-cpp');
	const noC = cFamily === 'disable' || cFamily === 'cpptools-inactive' && vscode.extensions.getExtension('ms-vscode.cpptools')?.isActive;
	const languages = vscode.extensions.getExtension(SWIFT) && !lsp.get('disable') ? lsp.get('supported-languages') ?? [] : [];
	return {
		clangd: !!vscode.extensions.getExtension(CLANGD) && clangd.get('enable') !== false,
		clangdExplicit: isExplicit(clangd, 'enable'),
		sourcekit: languages.filter(language => LANGUAGES.has(language) && !(noC && (language === 'c' || language === 'cpp'))),
		sourcekitExplicit: isExplicit(lsp, 'supported-languages'),
	};
}

class Owners {
	constructor(vscode, files) {
		this.vscode = vscode;
		this.files = files;
		this.markers = new Map();
		this.settings = readSettings(vscode);
		this.sides = { clangd: new Side(), sourcekit: new Side() };
		this.folders = new Set(); // Of the C-family documents opened so far: the providers are registered for these.
		const { workspace } = vscode;
		workspace.onDidOpenTextDocument(document => this.opened(document));
		workspace.onDidCloseTextDocument(document => this.isC(document) && this.updateClangd());
		workspace.onDidChangeWorkspaceFolders(() => this.refresh());
		vscode.extensions.onDidChange(() => this.refresh());
		workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('clangd.enable') || event.affectsConfiguration('swift.sourcekit-lsp.disable')) {
				this.refresh();
			}
		});
		const watcher = workspace.createFileSystemWatcher(WATCHED, false, true, false);
		const changed = () => {
			this.pending ??= Promise.resolve().then(() => { this.pending = undefined; this.refresh(); });
		};
		watcher.onDidCreate(changed);
		watcher.onDidDelete(changed);
		workspace.textDocuments.forEach(document => this.opened(document));
	}

	isC(document) {
		return LANGUAGES.has(document.languageId) && document.uri.scheme === 'file';
	}

	markerOf(folder, markers = this.markers) {
		return markers.has(folder) ? markers.get(folder)
			: nearestMarker(folder, this.vscode.workspace.getWorkspaceFolder(this.vscode.Uri.file(join(folder, '_')))?.uri.fsPath, this.files, markers);
	}

	owner(language, folder, { markers, settings } = this) {
		return ownerOf(language, this.markerOf(folder, markers), settings);
	}

	ownerOfDocument(document, state) {
		return this.owner(document.languageId, dirname(document.uri.fsPath), state);
	}

	documents() {
		return this.vscode.workspace.textDocuments.filter(document => this.isC(document));
	}

	opened(document) {
		if (!this.isC(document)) {
			return;
		}
		const folder = dirname(document.uri.fsPath);
		if (!this.folders.has(folder)) {
			this.folders.add(folder);
			this.register(folder);
		}
		this.updateClangd();
		if (this.ownerOfDocument(document) === 'sourcekit') {
			this.activateSwift();
		}
	}

	register(folder) {
		Object.values(this.sides).forEach(side => side.registrations.forEach(update => update(folder)));
	}

	/** Looks the markers up again and moves the documents whose owner changed: closed by the old client while it still matches them, then opened by the new one. */
	refresh() {
		const next = { markers: new Map(), settings: readSettings(this.vscode) };
		const moved = this.documents().map(document => ({ document, from: this.ownerOfDocument(document), to: this.ownerOfDocument(document, next) })).filter(({ from, to }) => from !== to);
		moved.forEach(({ document, from }) => this.sides[from]?.closed.forEach(listener => listener(document)));
		Object.assign(this, next);
		this.folders.forEach(folder => this.register(folder));
		moved.forEach(({ document, to }) => this.sides[to]?.opened.forEach(listener => listener(document)));
		this.updateClangd(moved.length > 0);
		const gained = moved.filter(({ to }) => to === 'sourcekit').map(({ document }) => document);
		// A Swift file has no other server to move from. A marker near it may still be the first one of its folder.
		const { activeTextEditor, visibleTextEditors } = this.vscode.window;
		const editors = [activeTextEditor, ...visibleTextEditors];
		const isServed = document => document?.languageId === 'swift' && document.uri.scheme === 'file' && this.markerOf(dirname(document.uri.fsPath)) !== undefined;
		if (gained.length > 0 || editors.some(editor => isServed(editor?.document))) {
			this.activateSwift();
			// swift-vscode adds the folder of a new marker when an editor in it gets the focus.
			const editor = editors.find(editor => gained.includes(editor?.document) || isServed(editor?.document));
			if (editor) {
				this.sides.sourcekit.focused.forEach(listener => listener(editor));
			}
		}
	}

	activateSwift() {
		const extension = this.vscode.extensions.getExtension(SWIFT);
		if (extension && !extension.isActive) {
			// Later: its bundle attaches to this state, which the first call is still building.
			Promise.resolve().then(() => extension.activate()).catch(error => console.error(error));
		}
	}

	/** clangd runs while it owns a document. */
	updateClangd(now = false) {
		if (!this.clangdReady) {
			return;
		}
		const needed = this.documents().some(document => this.ownerOfDocument(document) === 'clangd');
		if (needed || now) {
			clearTimeout(this.idle);
			this.idle = undefined;
		}
		if (needed && !this.clangdRuns) {
			this.clangdRuns = true;
			this.vscode.commands.executeCommand('clangd.activate');
		} else if (!needed && this.clangdRuns && now) {
			this.clangdRuns = false;
			this.vscode.commands.executeCommand('clangd.shutdown');
		} else if (!needed && this.clangdRuns) {
			this.idle ??= setTimeout(() => this.updateClangd(true), IDLE_MS);
		}
	}
}

class Side {
	constructor() {
		this.opened = new Set();
		this.closed = new Set();
		this.focused = new Set();
		this.registrations = new Set();
	}
}

/** `event` that also keeps its listeners in `listeners`, for `Owners.refresh` to call. */
function shared(event, listeners) {
	return (listener, thisArg, disposables) => {
		const bound = thisArg ? listener.bind(thisArg) : listener;
		listeners.add(bound);
		const subscription = event(bound);
		const disposable = { dispose: () => { listeners.delete(bound); subscription.dispose(); } };
		disposables?.push(disposable);
		return disposable;
	};
}

/**
 * Wraps the providers whose requests make sourcekit-lsp generate a Swift interface, so that it gets one at a time. Two
 * at once, as from Cmd held over a word and Cmd+B, both open the interface, and until it closes the server (Xcode 26.6
 * and 27.3) answers the later one's place in it with 0:0.
 */
function oneInterfaceAtATime() {
	let last = Promise.resolve();
	return (provider, method) => ({
		[method](document, position, token) {
			const answer = last.then(() => token?.isCancellationRequested ? undefined : provider[method](document, position, token));
			last = answer.then(() => { }, () => { });
			return answer;
		},
	});
}

const KEY = Symbol.for('rscode.cFamilyOwner');

/** The `vscode` of one of the two extensions: its language client sees the C-family documents of `side` only. */
function attach(vscode, side, scope = globalThis, files = disk) {
	const owners = scope[KEY] ??= new Owners(vscode, files);
	const { opened, closed, focused, registrations } = owners.sides[side];
	const isCFilter = filter => LANGUAGES.has(filter?.language) && (filter.scheme ?? 'file') === 'file' && !filter.pattern;

	// A selector has no negation, so the C-family part of a provider is registered for each folder with an open document.
	const register = original => (selector, ...rest) => {
		const filters = [selector].flat();
		const own = filters.filter(isCFilter);
		if (own.length === 0) {
			return original(selector, ...rest);
		}
		const others = filters.filter(filter => !isCFilter(filter));
		const always = others.length > 0 ? original(others, ...rest) : undefined;
		const perFolder = new Map();
		const update = folder => {
			const languages = own.filter(({ language }) => owners.owner(language, folder) === side);
			const key = languages.map(({ language }) => language).join();
			const current = perFolder.get(folder);
			if ((current?.key ?? '') === key) {
				return;
			}
			current?.registration.dispose();
			perFolder.delete(folder);
			if (key) {
				const pattern = new vscode.RelativePattern(vscode.Uri.file(folder), '*');
				perFolder.set(folder, { key, registration: original(languages.map(filter => ({ ...filter, scheme: 'file', pattern })), ...rest) });
			}
		};
		registrations.add(update);
		owners.folders.forEach(update);
		return {
			dispose: () => {
				registrations.delete(update);
				always?.dispose();
				perFolder.forEach(({ registration }) => registration.dispose());
				perFolder.clear();
			},
		};
	};

	const languages = Object.create(vscode.languages);
	Object.keys(vscode.languages)
		.filter(name => /^register.*Provider$/.test(name) && name !== 'registerWorkspaceSymbolProvider')
		.forEach(name => Object.defineProperty(languages, name, { value: register(vscode.languages[name]), configurable: true }));
	if (side === 'sourcekit') {
		const semanticTokens = languages.registerDocumentSemanticTokensProvider;
		Object.defineProperty(languages, 'registerDocumentSemanticTokensProvider', {
			value: (selector, provider, legend) => semanticTokens(selector, provider, tokenLegend(legend)),
		});
		const queued = oneInterfaceAtATime();
		['Definition', 'TypeDefinition'].forEach(kind => {
			const original = languages[`register${kind}Provider`];
			Object.defineProperty(languages, `register${kind}Provider`, {
				value: (selector, provider) => original(selector, queued(provider, `provide${kind}`)),
			});
		});
	}
	Object.defineProperty(languages, 'match', {
		value: (selector, document) => owners.isC(document) && owners.ownerOfDocument(document) !== side ? 0 : vscode.languages.match(selector, document),
	});
	const workspace = Object.create(vscode.workspace, {
		onDidOpenTextDocument: { value: shared(vscode.workspace.onDidOpenTextDocument, opened) },
		onDidCloseTextDocument: { value: shared(vscode.workspace.onDidCloseTextDocument, closed) },
	});
	const window = Object.create(vscode.window, { onDidChangeActiveTextEditor: { value: shared(vscode.window.onDidChangeActiveTextEditor, focused) } });
	const commands = side === 'sourcekit' ? withOneRestart(vscode.commands) : vscode.commands;
	// Own, enumerable properties: the bundles copy the module with `Object.getOwnPropertyNames`.
	return { ...vscode, commands, languages, workspace, window };
}

/** vscode-clangd's `activate` calls this instead of starting its server. */
function start(scope = globalThis) {
	scope[KEY].clangdReady = true;
	scope[KEY].updateClangd();
}

const attached = new Map();

module.exports = {
	attach, disk, nearestMarker, ownerOf, start,
	/** What the bundles' `require("vscode")` becomes. */
	vscodeFor(side) {
		if (!attached.has(side)) {
			attached.set(side, attach(require('vscode'), side));
		}
		return attached.get(side);
	},
};
