'use strict';
// The editor side: which target and configuration apply to a file, the decorations of its inactive branches, the
// status bar item, the hover and the commands. The hot path (an edit of a visible Swift file) is `render`: a scan of
// the directive lines, cached per document version, and the evaluation of the directives against an environment made
// once per target. It never waits for and never starts I/O; what it lacks is resolved in the background and renders
// again when it arrives.
const path = require('node:path');
const { scan, DIALECT } = require('./scan');
const { readProject, schemeApp } = require('./project');
const { sdkFor } = require('./settings');
const { SettingsStore } = require('./store');
const { knownNames, envFor, regionsFor, branchRows, directiveAt } = require('./model');
const { hoverText, sdkLabel } = require('./hover');
const { facts } = require('./platform');

const CHOICE_KEY = 'rscode.targetConditions.choice';
const DEBOUNCE_MS = 150;
const SELECTION_RECHECK_MS = 30000;
const CLANGD_FLAGS = ['compile_commands.json', 'build/compile_commands.json', 'out/compile_commands.json', 'compile_flags.txt'];
const SOURCEKIT_PROJECT = ['Package.swift', 'buildServer.json'];
const SKIPPED = '**/{Pods,.build,Carthage,DerivedData,SourcePackages,node_modules,.git}/**';
// CocoaPods' xcconfig files set conditions and macros of the app targets too, so they count for the stamp.
const SKIPPED_XCCONFIG = '**/{.build,DerivedData,SourcePackages,node_modules,.git}/**';

class Controller {
	/**
	 * `deps`: { run(file, args, options), readFile(path) → text, stat(path) → mtimeMs or undefined, readdir(path) →
	 * names }, all asynchronous.
	 */
	constructor(vscode, context, deps) {
		this.vscode = vscode;
		this.context = context;
		this.deps = deps;
		this.generation = 0;
		this.scans = new Map();
		this.contexts = new Map();
		this.applied = new Map();
		this.timers = new Map();
		this.models = new Map();
		this.memberships = new Map();
		this.xcconfigStamp = undefined;
		this.selectionPromise = undefined;
		this.selectionCheckedAt = 0;
		this.loaders = new Set();
		this.disposables = [];
		this.store = new SettingsStore({
			run: (file, args, options) => deps.run(file, args, options),
			stamp: project => this.stamp(project),
			memento: context.workspaceState,
		});
	}

	config() {
		const config = this.vscode.workspace.getConfiguration('rscode.targetConditions');
		return { enabled: config.get('enabled', true), opacity: config.get('opacity', 0.55) };
	}

	start() {
		const { vscode } = this;
		this.createDecoration();
		this.status = vscode.window.createStatusBarItem('rscode.targetConditions.status', vscode.StatusBarAlignment.Left, 0);
		this.status.name = 'Target Conditions';
		this.status.command = 'rscode.targetConditions.select';
		const selector = Object.keys(DIALECT).map(language => ({ language, scheme: 'file' }));
		const watcher = vscode.workspace.createFileSystemWatcher('**/{project.pbxproj,*.xcconfig,*.xcscheme}');
		const changed = uri => this.projectChanged(uri.fsPath);
		this.disposables.push(
			this.status,
			watcher,
			watcher.onDidChange(changed),
			watcher.onDidCreate(changed),
			watcher.onDidDelete(changed),
			vscode.commands.registerCommand('rscode.targetConditions.select', () => this.select()),
			vscode.commands.registerCommand('rscode.targetConditions.showConditions', () => this.showConditions()),
			vscode.commands.registerCommand('rscode.targetConditions.refresh', () => this.refresh()),
			vscode.languages.registerHoverProvider(selector, { provideHover: (document, position) => this.hover(document, position) }),
			vscode.window.onDidChangeVisibleTextEditors(() => this.renderVisible()),
			vscode.window.onDidChangeActiveTextEditor(() => this.updateStatus()),
			vscode.window.onDidChangeWindowState(state => void (state.focused && this.recheckSelection())),
			vscode.workspace.onDidChangeTextDocument(event => this.edited(event.document)),
			vscode.workspace.onDidCloseTextDocument(document => this.scans.delete(document.uri.toString())),
			vscode.workspace.onDidChangeConfiguration(event => {
				if (event.affectsConfiguration('rscode.targetConditions')) {
					this.createDecoration();
					this.applied.clear();
					this.renderVisible();
				}
				if (event.affectsConfiguration('sweetpad.build')) this.selectionChanged();
			}),
			{ dispose: () => this.dispose() },
		);
		this.renderVisible();
	}

	dispose() {
		this.disposed = true;
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		this.decoration?.dispose();
		this.destinationSubscription?.dispose();
	}

	createDecoration() {
		this.decoration?.dispose();
		const opacity = Math.min(1, Math.max(0.1, Number(this.config().opacity) || 0.55));
		// vscode-clangd's inactive regions: whole lines at reduced opacity, the directives themselves left lit.
		this.decoration = this.vscode.window.createTextEditorDecorationType({ isWholeLine: true, opacity: String(opacity) });
	}

	bump() {
		// A load that finishes after deactivation must not touch the editors.
		if (this.disposed) return;
		this.generation++;
		this.contexts.clear();
		this.renderVisible();
	}

	selectionChanged() {
		this.selectionPromise = undefined;
		this.bump();
	}

	projectChanged(file) {
		if (file.endsWith('.xcconfig')) this.xcconfigStamp = undefined;
		if (file.endsWith('project.pbxproj')) this.memberships.clear();
		this.bump();
	}

	refresh() {
		this.store.clear();
		this.models.clear();
		this.memberships.clear();
		this.xcconfigStamp = undefined;
		this.selectionChanged();
	}

	supported(document) {
		return document?.uri?.scheme === 'file' && DIALECT[document.languageId] !== undefined;
	}

	scanOf(document) {
		const key = document.uri.toString();
		const cached = this.scans.get(key);
		if (cached && cached.version === document.version && cached.languageId === document.languageId) return cached.scanned;
		const scanned = scan(document.getText(), document.languageId);
		this.scans.set(key, { version: document.version, languageId: document.languageId, scanned });
		return scanned;
	}

	edited(document) {
		if (!this.supported(document)) return;
		const key = document.uri.toString();
		const editors = () => this.vscode.window.visibleTextEditors.filter(editor => editor.document.uri.toString() === key);
		if (!editors().length) return;
		clearTimeout(this.timers.get(key));
		this.timers.set(key, setTimeout(() => {
			this.timers.delete(key);
			for (const editor of editors()) this.render(editor);
		}, DEBOUNCE_MS));
	}

	renderVisible() {
		if (this.disposed) return;
		const visible = this.vscode.window.visibleTextEditors;
		for (const editor of this.applied.keys()) if (!visible.includes(editor)) this.applied.delete(editor);
		for (const editor of visible) this.render(editor);
		this.updateStatus();
	}

	apply(editor, ranges) {
		const signature = ranges.map(range => `${range.start}-${range.end}`).join(',');
		if (this.applied.get(editor) === signature) return;
		this.applied.set(editor, signature);
		const { Range } = this.vscode;
		editor.setDecorations(this.decoration, ranges.map(range => new Range(range.start, 0, range.end, 0)));
	}

	/** Decorates one editor from what is known now; starts resolving what is not. */
	render(editor) {
		const document = editor.document;
		if (!this.supported(document) || !this.config().enabled) return this.apply(editor, []);
		const resolved = this.contextNow(document);
		if (!resolved) return;
		const target = resolved.chosenTarget;
		if (!target || !resolved.memberOfChosen) return this.apply(editor, []);
		const scanned = this.scanOf(document);
		if (!scanned.directives.length) return this.apply(editor, []);
		const env = envFor(target, scanned, document.languageId, resolved.evaluation);
		this.apply(editor, regionsFor(scanned, env, document.lineCount).inactive);
	}

	/** The resolved context of the document for the current generation, or undefined while it is being resolved. */
	contextNow(document) {
		const file = document.uri.fsPath;
		const entry = this.contexts.get(file);
		if (entry?.value) return entry.value;
		if (!entry) this.resolveContext(document);
		return undefined;
	}

	resolveContext(document) {
		const file = document.uri.fsPath;
		const existing = this.contexts.get(file);
		if (existing) return existing.promise;
		const generation = this.generation;
		const entry = {};
		entry.promise = this.resolve(file, document.languageId).catch(error => ({ note: `Target Conditions failed: ${error.message}` })).then(value => {
			if (this.generation === generation && !this.disposed) {
				entry.value = value;
				for (const editor of this.vscode.window.visibleTextEditors) if (editor.document.uri.fsPath === file) this.render(editor);
				this.updateStatus();
			}
			return value;
		});
		this.contexts.set(file, entry);
		return entry.promise;
	}

	async api() {
		const extension = this.vscode.extensions.getExtension('rscode.xcode');
		if (!extension) return undefined;
		if (!extension.isActive) {
			try {
				await extension.activate();
			} catch {
				return undefined;
			}
		}
		return extension.exports;
	}

	/** The Xcode extension's container and choices; without a chosen scheme or destination, the first container found. */
	selection() {
		if (!this.selectionPromise) this.selectionCheckedAt = Date.now();
		this.selectionPromise ??= (async () => {
			const containers = await this.containers();
			if (!containers.length) return undefined;
			const api = await this.api();
			if (api && !this.destinationSubscription && typeof api.observeDestination === 'function') {
				let first = true;
				this.destinationSubscription = api.observeDestination(() => {
					if (first) first = false;
					else this.selectionChanged();
				});
			}
			const chosen = typeof api?.selection === 'function' ? await api.selection({ ask: false }).catch(() => undefined) : undefined;
			if (chosen?.container) return { ...chosen, api };
			return { container: containers[0], api };
		})();
		return this.selectionPromise;
	}

	async containers() {
		const { workspace } = this.vscode;
		const markers = await workspace.findFiles('**/{project.pbxproj,contents.xcworkspacedata}', SKIPPED, 200);
		const found = new Map();
		for (const uri of markers) {
			const folder = path.dirname(uri.fsPath);
			const extension = path.extname(folder);
			if (extension === '.xcworkspace' && path.extname(path.dirname(folder)) === '.xcodeproj') continue;
			if (extension === '.xcworkspace' || extension === '.xcodeproj') found.set(folder, { kind: extension === '.xcworkspace' ? 'workspace' : 'project', path: folder });
		}
		const depth = container => container.path.split('/').length;
		return [...found.values()].sort((a, b) => depth(a) - depth(b) || (a.kind === b.kind ? 0 : a.kind === 'workspace' ? -1 : 1) || a.path.localeCompare(b.path));
	}

	async stamp(project) {
		const mtime = await this.deps.stat(path.join(project, 'project.pbxproj'));
		if (this.xcconfigStamp === undefined) {
			this.xcconfigStamp = (async () => {
				const files = await this.vscode.workspace.findFiles('**/*.xcconfig', SKIPPED_XCCONFIG, 2000);
				const parts = await Promise.all(files.map(async uri => `${uri.fsPath}@${await this.deps.stat(uri.fsPath)}`));
				return parts.sort().join('|');
			})();
		}
		return `${mtime}#${await this.xcconfigStamp}`;
	}

	async model(project) {
		const mtime = await this.deps.stat(path.join(project, 'project.pbxproj'));
		const cached = this.models.get(project);
		if (cached && cached.mtime === mtime) return cached.model;
		const model = readProject(await this.deps.readFile(path.join(project, 'project.pbxproj')));
		this.models.set(project, { mtime, model });
		return model;
	}

	/** 'project:id' of each target compiling the file, as rscode.xcode's `targetsForFile` reports them. */
	async membership(file, selection) {
		let found = this.memberships.get(file);
		if (!found) {
			const api = selection.api;
			found = typeof api?.targetsForFile === 'function' ? api.targetsForFile(file, selection.container.path).catch(() => []) : Promise.resolve([]);
			this.memberships.set(file, found);
		}
		return found;
	}

	async schemeApp(selection, projects) {
		if (!selection.scheme) return undefined;
		const places = [selection.container.path, ...projects];
		for (const place of places) {
			const shared = path.join(place, 'xcshareddata', 'xcschemes', `${selection.scheme}.xcscheme`);
			const candidates = [shared];
			const users = await this.deps.readdir(path.join(place, 'xcuserdata')).catch(() => []);
			for (const user of users) candidates.push(path.join(place, 'xcuserdata', user, 'xcschemes', `${selection.scheme}.xcscheme`));
			for (const candidate of candidates) {
				const text = await this.deps.readFile(candidate).catch(() => undefined);
				const app = text && schemeApp(text);
				if (app) return { ...app, project: app.container ? path.resolve(path.dirname(selection.container.path), app.container) : undefined };
			}
		}
		return undefined;
	}

	choices() {
		return this.context.workspaceState.get(CHOICE_KEY) ?? {};
	}

	/** The target the scheme runs when it is in this project, else the target named as the scheme, else the file's. */
	automatic(model, project, selection, app, members) {
		const apps = model.targets.filter(target => target.app);
		const target = (app && (app.project === undefined || app.project === project) && model.targets.find(item => item.id === app.id))
			?? apps.find(item => item.name === selection.scheme)
			?? apps.find(item => members.has(item.name))
			?? model.targets.find(item => members.has(item.name))
			?? apps[0]
			?? model.targets[0];
		const configuration = model.configurations.includes(selection.configuration) ? selection.configuration : model.defaultConfiguration ?? model.configurations[0];
		return { target: target?.name, configuration };
	}

	async resolve(file, languageId) {
		const selection = await this.selection();
		if (!selection) return { note: 'No Xcode project or workspace is open.' };
		const memberships = await this.membership(file, selection);
		const projects = [...new Set(memberships.map(item => item.slice(0, item.lastIndexOf(':'))))];
		const app = await this.schemeApp(selection, projects);
		const project = projects[0] ?? app?.project ?? (selection.container.kind === 'project' ? selection.container.path : undefined);
		if (!project) return { note: 'This file is in no target of the open workspace, so nothing is dimmed.' };
		const model = await this.model(project);
		const ids = new Set(memberships.filter(item => item.startsWith(project + ':')).map(item => item.slice(project.length + 1)));
		const members = new Set(model.targets.filter(target => ids.has(target.id)).map(target => target.name));
		const automatic = this.automatic(model, project, selection, app, members);
		const stored = this.choices()[project];
		const storedTarget = stored && model.targets.some(target => target.name === stored.target) ? stored.target : undefined;
		const chosen = {
			target: storedTarget ?? automatic.target,
			configuration: storedTarget && model.configurations.includes(stored.configuration) ? stored.configuration : automatic.configuration,
			sdk: sdkFor(selection.destination),
			auto: !storedTarget,
		};
		const base = { project, model, members, chosen, automatic, selection };
		if (!chosen.target || !chosen.configuration) return { ...base, note: 'The project has no target to read build settings from.' };
		const entry = this.store.peek(project, chosen.configuration, chosen.sdk);
		this.loadInBackground(project, model, chosen);
		const targets = entry?.targets;
		const chosenTarget = targets?.find(target => target.name === chosen.target);
		const others = model.configurations.map(configuration => this.store.peek(project, configuration, chosen.sdk)?.targets);
		const compiler = chosenTarget ? await this.store.compiler(chosenTarget.xcodeVersion) : undefined;
		const evaluation = { known: knownNames([targets, ...others]), compiler, chosenSdk: chosen.sdk !== undefined };
		const memberOfChosen = members.has(chosen.target);
		let note;
		if (!members.size) note = 'This file is in no target of the project, so nothing is dimmed.';
		else if (!memberOfChosen) note = `This file is not in ${chosen.target}, so nothing is dimmed. It is in ${[...members].sort().join(', ')}.`;
		else if (entry?.error) note = entry.error;
		const clangd = DIALECT[languageId] === 'c' && memberOfChosen ? await this.clangdOwns(file) : undefined;
		if (clangd) note = `clangd dims the inactive regions of this file, from ${clangd}, so Target Conditions leaves it alone.`;
		return { ...base, targets, chosenTarget, evaluation, memberOfChosen: memberOfChosen && !clangd, note, loading: !entry };
	}

	/**
	 * The file clangd takes its flags from, when clangd serves this C-family file and so shows its inactive regions
	 * itself: the nearest marker decides, as port/tools/build/c-family-owner.js does (flags first in a folder, then a
	 * project sourcekit-lsp builds, then `.clangd`). Undefined when sourcekit-lsp serves it, which shows none.
	 */
	async clangdOwns(file) {
		if (!this.vscode.extensions.getExtension('llvm-vs-code-extensions.vscode-clangd')) return undefined;
		const root = this.vscode.workspace.getWorkspaceFolder?.({ scheme: 'file', fsPath: file })?.uri.fsPath ?? path.parse(file).root;
		const exists = async candidate => (await this.deps.stat(candidate)) !== undefined;
		for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
			for (const name of CLANGD_FLAGS) if (await exists(path.join(dir, name))) return name;
			for (const name of SOURCEKIT_PROJECT) if (await exists(path.join(dir, name))) return undefined;
			if (await exists(path.join(dir, '.clangd'))) return '.clangd';
			if (dir === root || path.dirname(dir) === dir) return undefined;
		}
	}

	/**
	 * Loads the chosen configuration's settings, then the other configurations' (they decide which names are known),
	 * one loader per project and SDK at a time. Each load that changes what is shown renders again.
	 */
	loadInBackground(project, model, chosen) {
		const key = `${project}\n${chosen.sdk}`;
		if (this.loaders.has(key)) return;
		this.loaders.add(key);
		const order = [chosen.configuration, ...model.configurations.filter(name => name !== chosen.configuration)];
		(async () => {
			for (const configuration of order) {
				const before = this.store.peek(project, configuration, chosen.sdk);
				const loaded = await this.store.get(project, configuration, chosen.sdk);
				if (loaded !== before) this.bump();
			}
		})().catch(() => undefined).finally(() => this.loaders.delete(key));
	}

	/** Asks the Xcode extension again (it runs `xcodebuild -list`), at most every 30 s, and renders only on a change. */
	async recheckSelection() {
		if (!this.selectionPromise || Date.now() - this.selectionCheckedAt < SELECTION_RECHECK_MS) return;
		this.selectionCheckedAt = Date.now();
		const before = await this.selectionPromise;
		this.selectionPromise = undefined;
		const after = await this.selection();
		const key = value => JSON.stringify(value && [value.container, value.scheme, value.configuration, value.destination]);
		if (key(before) !== key(after)) this.bump();
	}

	activeDocument() {
		const document = this.vscode.window.activeTextEditor?.document;
		return this.supported(document) ? document : undefined;
	}

	updateStatus() {
		const document = this.activeDocument();
		if (!document || !this.config().enabled) return this.status.hide();
		const entry = this.contexts.get(document.uri.fsPath);
		// While the file is resolved again (after a change of choice or settings) the item keeps its text.
		if (!entry) this.resolveContext(document);
		if (!entry?.value) return;
		const resolved = entry.value;
		if (!resolved.chosen) return this.status.hide();
		const { chosen } = resolved;
		const spin = resolved.loading ? '$(loading~spin) ' : '';
		this.status.text = `${spin}Conditions: ${chosen.target} · ${chosen.configuration}`;
		this.status.tooltip = [
			`Inactive #if branches are dimmed for ${chosen.target} (${chosen.configuration}, ${sdkLabel(chosen.sdk)})${chosen.auto ? ', following the scheme' : ''}.`,
			resolved.note,
			'Click to choose another target or configuration.',
		].filter(Boolean).join('\n');
		this.status.show();
	}

	async activeContext() {
		const document = this.activeDocument();
		if (!document) return undefined;
		return this.resolveContext(document);
	}

	async select() {
		const { vscode } = this;
		const resolved = await this.activeContext();
		if (!resolved?.model) {
			vscode.window.showInformationMessage(resolved?.note ?? 'Open a Swift or Objective-C file of an Xcode project to choose its target.');
			return;
		}
		const { model, project, automatic, chosen } = resolved;
		const separator = vscode.QuickPickItemKind?.Separator ?? -1;
		const label = target => `${target.app ? '$(device-mobile)' : '$(symbol-module)'} ${target.name}`;
		const items = [
			{ label: '$(sync) Follow Scheme', description: `${automatic.target} · ${automatic.configuration}`, auto: true, picked: chosen.auto },
			{ label: 'Application Targets', kind: separator },
			...model.targets.filter(target => target.app).map(target => ({ label: label(target), description: resolved.members.has(target.name) ? 'contains this file' : '', target: target.name })),
			{ label: 'Other Targets', kind: separator },
			...model.targets.filter(target => !target.app).map(target => ({ label: label(target), description: target.productType.replace('com.apple.product-type.', ''), target: target.name })),
		].filter((item, index, all) => item.kind !== separator || (all[index + 1] && all[index + 1].kind !== separator));
		const picked = await vscode.window.showQuickPick(items, { title: 'Target Conditions: Choose Target', placeHolder: `${chosen.target} · ${chosen.configuration}` });
		if (!picked) return;
		const choices = { ...this.choices() };
		if (picked.auto) {
			delete choices[project];
		} else {
			const configuration = await vscode.window.showQuickPick(model.configurations.map(name => ({ label: name, description: name === chosen.configuration ? 'current' : '' })), { title: `Target Conditions: Choose Configuration of ${picked.target}` });
			if (!configuration) return;
			choices[project] = { target: picked.target, configuration: configuration.label };
		}
		await this.context.workspaceState.update(CHOICE_KEY, choices);
		this.bump();
	}

	async showConditions() {
		const { vscode } = this;
		const resolved = await this.activeContext();
		const target = resolved?.chosenTarget;
		if (!target) {
			vscode.window.showInformationMessage(resolved?.note ?? (resolved?.loading ? 'The build settings are still being read.' : 'Open a Swift or Objective-C file of an Xcode project first.'));
			return;
		}
		const platform = facts(target, { chosenSdk: resolved.evaluation.chosenSdk });
		const known = value => (value === undefined ? 'unknown' : String(value));
		const separator = vscode.QuickPickItemKind?.Separator ?? -1;
		const items = [
			{ label: 'Swift', kind: separator },
			...target.swift.map(name => ({ label: name, description: 'SWIFT_ACTIVE_COMPILATION_CONDITIONS or OTHER_SWIFT_FLAGS' })),
			{ label: 'Objective-C', kind: separator },
			...target.objc.map(([name, value]) => ({ label: value === '1' ? name : `${name}=${value}`, description: 'GCC_PREPROCESSOR_DEFINITIONS or OTHER_CFLAGS' })),
			{ label: 'Platform', kind: separator },
			{ label: `os(${known(platform.os)})` },
			{ label: `arch(${known(platform.arch)})` },
			{ label: `targetEnvironment(simulator): ${known(platform.simulator)}` },
			{ label: `targetEnvironment(macCatalyst): ${known(platform.catalyst)}` },
			{ label: `Swift language mode ${target.swiftMode || 'unknown'}, compiler ${resolved.evaluation.compiler ?? 'unknown'}` },
		];
		const { chosen } = resolved;
		await vscode.window.showQuickPick(items, { title: `Active Compilation Conditions: ${chosen.target} · ${chosen.configuration} · ${sdkLabel(chosen.sdk)}` });
	}

	async hover(document, position) {
		if (!this.config().enabled) return undefined;
		const scanned = this.scanOf(document);
		const directive = directiveAt(scanned, position.line);
		if (!directive || directive.kind === 'endif') return undefined;
		const resolved = await this.resolveContext(document);
		const rows = resolved.targets && resolved.chosen
			? branchRows(scanned, directive.line, document.languageId, { targets: resolved.targets, members: resolved.members, chosen: resolved.chosen.target, context: resolved.evaluation, lineCount: document.lineCount })
			: [];
		const text = hoverText({ kind: directive.kind, rows, chosen: resolved.chosen, note: resolved.note, loading: resolved.loading });
		const markdown = new this.vscode.MarkdownString(text, true);
		markdown.supportThemeIcons = true;
		return new this.vscode.Hover(markdown, new this.vscode.Range(directive.line, 0, directive.endLine, Number.MAX_SAFE_INTEGER));
	}
}

module.exports = { Controller, CHOICE_KEY };
