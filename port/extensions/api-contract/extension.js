'use strict';
// API Contract: what a change of an OpenAPI description does to its clients, next to the line that does it.
const fs = require('node:fs');
const path = require('node:path');
const { load, isApiText, refsOf } = require('./lib/spec');
const { compare, headline, markdown } = require('./lib/diff');
const { lint } = require('./lib/lint');
const { requestText, nameOf } = require('./lib/request');
const { literals, find } = require('./lib/usage');
const { get, text } = require('./lib/yaml');
const { baseOf, show, changed: changedFiles, configure } = require('./lib/git');
const { flat } = require('./lib/safe');
const { guarded } = require('../agent-workspace/lib/notify');

const CMD = name => `rscode.apiContract.${name}`;
const SCHEME = 'islecode-api-contract';
const SELECTOR = ['yaml', 'json', 'jsonc'].map(language => ({ language, scheme: 'file' }));
const EXCLUDE = '**/{node_modules,.git,dist,build,out,target,vendor,Pods,.next,coverage}/**';
const SOURCES = '**/*.{js,jsx,ts,tsx,mjs,cjs,vue,svelte,py,rb,go,rs,java,kt,swift,m,mm,cs,php,scala,dart,ex,exs,sh,http,rest,html}';
const MAX_SPEC = 8 * 1024 * 1024;
const MAX_SOURCE = 512 * 1024;
const MAX_SOURCES = 4000;
const SPECS = '**/*.{yaml,yml,json}';
// Descriptions that are not open and are kept in Problems.
const MAX_CLOSED = 20;
const skipped = new RegExp(`(^|/)(node_modules|\\.git|dist|build|out|target|vendor|Pods|\\.next|coverage)/`);

const posix = file => file.split(path.sep).join('/');
const inside = (root, file) => {
	const relative = path.relative(root, file);
	return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/** A regular file of at most `max` bytes that does not lead out of `root`, or nothing. */
async function readBounded(root, file, max) {
	try {
		const real = await fs.promises.realpath(file);
		if (!inside(root, real)) {
			return;
		}
		const stat = await fs.promises.stat(real);
		return stat.isFile() && stat.size <= max ? await fs.promises.readFile(real, 'utf8') : undefined;
	} catch {
		return;
	}
}

exports.activate = (context, vscode = require('vscode')) => {
	const say = guarded(vscode.window);
	const diagnostics = vscode.languages.createDiagnosticCollection('API Contract');
	const lensesChanged = new vscode.EventEmitter();
	const reportChanged = new vscode.EventEmitter();
	const reports = new Map();
	// By the path of the description that was opened.
	const analyses = new Map();
	const shown = new Map();
	const timers = new Map();
	const usages = new Map();
	let baseBundles = new Map();
	let bases = new Map();

	const isApi = document => document.uri.scheme === 'file' && /^(yaml|jsonc?)$/.test(document.languageId) && isApiText(document.getText());

	function rootOf(uri) {
		const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath ?? path.dirname(uri.fsPath);
		try {
			return { folder, root: fs.realpathSync(folder) };
		} catch {
			return { folder, root: folder };
		}
	}

	function readWorking(folder, root) {
		return async relative => {
			const file = path.join(folder, relative);
			const open = vscode.workspace.textDocuments.find(document => document.uri.scheme === 'file' && document.uri.fsPath === file);
			return open ? open.getText() : readBounded(root, file, MAX_SPEC);
		};
	}

	function baseFor(root) {
		const cached = bases.get(root);
		if (cached && Date.now() - cached.time < 5000) {
			return cached.base;
		}
		const branch = vscode.workspace.getConfiguration('rscode.apiContract').get('baseBranch', '');
		configure(vscode.workspace.getConfiguration('git').get('path'));
		const base = baseOf(root, branch);
		bases.set(root, { base, time: Date.now() });
		return base;
	}

	async function changesOf(root, entry, bundle) {
		if (!vscode.workspace.isTrusted) {
			return { note: 'Trust the folder to compare with the base.' };
		}
		const base = await baseFor(root);
		if (!base) {
			return { note: 'There is no commit to compare with.' };
		}
		const inRepository = relative => posix(path.relative(base.root, path.join(root, relative)));
		const key = `${base.base}:${root}:${entry}`;
		let before = baseBundles.get(key);
		if (!before) {
			before = load(entry, relative => show(base.root, base.base, inRepository(relative)));
			baseBundles.set(key, before);
			if (baseBundles.size > 4) {
				baseBundles.delete(baseBundles.keys().next().value);
			}
		}
		before = await before;
		if (!before.root) {
			return { base, note: before.files.get(entry)?.missing ? 'The file is new: there is nothing to compare with.' : 'The base version cannot be read.' };
		}
		if (!bundle.root) {
			return { base, note: 'The file cannot be read, so it is not compared.' };
		}
		const partial = [before, bundle].some(side => [...side.files.values()].some(file => !file.root));
		return { base, changes: compare(before, bundle), note: partial ? 'Some referenced files could not be read: the comparison may be incomplete.' : undefined };
	}

	async function analyze(uri) {
		const { folder, root } = rootOf(uri);
		const entry = posix(path.relative(folder, uri.fsPath));
		const bundle = await load(entry, readWorking(folder, root));
		const compared = bundle.isApi || !bundle.root ? await changesOf(root, entry, bundle) : {};
		const problems = bundle.isApi || !bundle.root ? lint(bundle) : [];
		return { uri, folder, entry, bundle, problems, ...compared };
	}

	const range = at => new vscode.Range(at.line, at.column, at.line, at.endLine === undefined || at.endLine === at.line ? Math.max(at.endColumn ?? 0, at.column + 1) : 1000);

	function publish() {
		const files = new Map();
		const seen = new Set();
		const add = (file, at, message, severity) => {
			const key = `${file}:${at.line}:${at.column}:${message}`;
			if (seen.has(key)) {
				return;
			}
			seen.add(key);
			const diagnostic = new vscode.Diagnostic(range(at), message, severity);
			diagnostic.source = 'API Contract';
			if (!files.has(file)) {
				files.set(file, []);
			}
			files.get(file).push(diagnostic);
		};
		const severities = { error: vscode.DiagnosticSeverity.Error, warning: vscode.DiagnosticSeverity.Warning, information: vscode.DiagnosticSeverity.Information };
		for (const { folder, problems, changes } of shown.values()) {
			for (const problem of problems) {
				add(path.join(folder, problem.file), problem.at, problem.message, severities[problem.severity]);
			}
			for (const change of changes ?? []) {
				if (change.level === 'breaking') {
					const more = change.operations.length > 1 ? ` and ${change.operations.length - 1} more` : '';
					add(path.join(folder, change.file), change.at, `${change.message.replace(/`/g, '"')} Breaking ${change.direction} change in ${flat(change.operations[0])}${more}.`, severities.warning);
				}
			}
		}
		diagnostics.clear();
		for (const [file, list] of files) {
			diagnostics.set(vscode.Uri.file(file), list);
		}
	}

	/** The analysis of a document, shared by everything that asks for this version of it. */
	function analysisOf(document) {
		const key = document.uri.fsPath;
		let known = analyses.get(key);
		if (!known || known.version !== document.version) {
			known = { version: document.version, result: analyze(document.uri) };
			analyses.set(key, known);
			known.result.then(result => {
				if (analyses.get(key) === known) {
					shown.set(key, result);
					publish();
					lensesChanged.fire();
				}
			}, error => console.error(`API Contract: ${error.stack ?? error}`));
		}
		return known.result;
	}

	function schedule(document, delay) {
		const key = document.uri.fsPath;
		clearTimeout(timers.get(key));
		timers.set(key, setTimeout(() => {
			timers.delete(key);
			if (isApi(document)) {
				void analysisOf(document);
			}
		}, delay));
	}

	/** A file changed: descriptions that are it or read it are analyzed again. */
	function changed(document, delay) {
		if (document.uri.scheme !== 'file') {
			return;
		}
		if (/^(yaml|jsonc?)$/.test(document.languageId)) {
			for (const [key, result] of shown) {
				if (key !== document.uri.fsPath && [...result.bundle.files.keys()].some(file => path.join(result.folder, file) === document.uri.fsPath)) {
					analyses.delete(key);
					const owner = vscode.workspace.textDocuments.find(open => open.uri.fsPath === key);
					if (owner) {
						schedule(owner, delay);
					}
				}
			}
		} else {
			usages.clear();
		}
		if (shown.has(document.uri.fsPath) || isApi(document)) {
			schedule(document, delay);
		}
	}

	function close(document) {
		const key = document.uri.fsPath;
		clearTimeout(timers.get(key));
		analyses.delete(key);
		usages.delete(key);
		// What it breaks stays listed, now as the file on disk says it.
		if (shown.delete(key)) {
			publish();
			later(document.uri);
		}
	}

	const openDocument = file => vscode.workspace.textDocuments.find(document => !document.isClosed && document.uri.fsPath === file);
	const specText = async uri => {
		const content = await readBounded(rootOf(uri).root, uri.fsPath, MAX_SPEC);
		return content !== undefined && isApiText(content);
	};

	/** Puts what a description that is not open breaks into Problems; lint waits until it is opened. */
	async function check(uri) {
		const key = uri.fsPath;
		if (openDocument(key)) {
			return analysisOf(openDocument(key));
		}
		const result = await specText(uri) ? await analyze(uri) : undefined;
		if (openDocument(key)) {
			return result;
		}
		const known = shown.delete(key);
		if (result?.changes?.length) {
			shown.set(key, { ...result, problems: [], closed: true });
			const closed = [...shown].filter(([, entry]) => entry.closed);
			if (closed.length > MAX_CLOSED) {
				shown.delete(closed[0][0]);
			}
		}
		if (known || shown.has(key)) {
			publish();
		}
		return result;
	}

	const pending = new Map();
	function later(uri) {
		pending.set(uri.fsPath, uri);
		clearTimeout(timers.get(''));
		timers.set('', setTimeout(async () => {
			const batch = [...pending.values()].slice(0, 50);
			pending.clear();
			for (const uri of batch) {
				await check(uri).catch(error => console.error(`API Contract: ${error.stack ?? error}`));
			}
		}, 500));
	}

	/** A json or yaml file changed on disk, open or not: an agent may have written it. */
	function onDisk(uri) {
		if (skipped.test(posix(vscode.workspace.asRelativePath(uri))) || openDocument(uri.fsPath)) {
			return;
		}
		let owned = false;
		for (const [key, result] of shown) {
			if ([...result.bundle.files.keys()].some(file => path.join(result.folder, file) === uri.fsPath)) {
				analyses.delete(key);
				later(result.uri);
				owned = true;
			}
		}
		if (!owned) {
			later(uri);
		}
	}

	async function specFiles(signal) {
		const found = [];
		for (const uri of await vscode.workspace.findFiles(SPECS, EXCLUDE, 2000)) {
			signal?.throwIfAborted();
			if (await specText(uri)) {
				found.push(uri);
			}
		}
		return found;
	}

	/** The descriptions under a folder that differ from the base, themselves or a file they read. */
	async function changedSpecs(folder, signal) {
		const { root } = rootOf(vscode.Uri.file(folder));
		const base = vscode.workspace.isTrusted && await baseFor(root);
		if (!base) {
			return [];
		}
		const changed = (await changedFiles(root, base.base, signal)).filter(file => !skipped.test(file)).slice(0, 200);
		const found = new Map();
		const fragments = new Set();
		for (const relative of changed) {
			const uri = vscode.Uri.file(path.join(folder, relative));
			if (await specText(uri)) {
				found.set(uri.fsPath, uri);
			} else {
				fragments.add(uri.fsPath);
			}
		}
		// Schemas are often files of their own: find the descriptions that read a changed one.
		for (const uri of fragments.size ? await specFiles(signal) : []) {
			if (!found.has(uri.fsPath) && inside(folder, uri.fsPath)) {
				const at = rootOf(uri);
				const bundle = await load(posix(path.relative(at.folder, uri.fsPath)), readWorking(at.folder, at.root));
				if ([...bundle.files.keys()].some(file => fragments.has(path.join(at.folder, file)))) {
					found.set(uri.fsPath, uri);
				}
			}
		}
		return [...found.values()];
	}

	/** Read-only facts for Pull Request Brief: the breaking changes by the file that makes them. */
	async function brief(folder, { signal } = {}) {
		const files = new Map();
		const seen = new Set();
		for (const uri of await changedSpecs(folder, signal)) {
			signal?.throwIfAborted();
			const result = await analyze(uri);
			for (const change of result.changes ?? []) {
				const file = posix(path.relative(folder, path.join(result.folder, change.file)));
				const key = `${file}:${change.at.line}:${change.direction}:${change.message}`;
				if (change.level !== 'breaking' || seen.has(key)) {
					continue;
				}
				seen.add(key);
				if (!files.has(file)) {
					files.set(file, []);
				}
				files.get(file).push({ rule: 'breaking-api-change', severity: 'error', line: change.at.line + 1, title: `Breaking ${change.direction} change in ${flat(change.operations[0])}`, message: change.message.replace(/`/g, '"') });
			}
		}
		return { files: [...files].map(([file, findings]) => ({ path: file, findings })) };
	}

	/** One pass over the sources for every route of a description: route → `[{ file, line }]`. */
	async function scan(routes, skip, token) {
		const wanted = routes.map(route => [route, literals(route)]).filter(([, parts]) => parts);
		const found = new Map(wanted.map(([route]) => [route, []]));
		for (const uri of wanted.length ? await vscode.workspace.findFiles(SOURCES, EXCLUDE, MAX_SOURCES, token) : []) {
			if (token?.isCancellationRequested) {
				return;
			}
			if (uri.fsPath === skip) {
				continue;
			}
			const content = await readBounded(rootOf(uri).root, uri.fsPath, MAX_SOURCE);
			if (content === undefined) {
				continue;
			}
			for (const [route, parts] of wanted) {
				const at = find(content, parts);
				if (at >= 0) {
					let line = 0;
					for (let i = content.indexOf('\n'); i >= 0 && i < at; i = content.indexOf('\n', i + 1)) {
						line++;
					}
					found.get(route).push({ uri, line });
				}
			}
		}
		return found;
	}

	/** The uses of every route, once known; the first ask starts the scan and redraws when it ends. */
	function usagesOf(result) {
		const key = result.uri.fsPath;
		const routes = result.bundle.operations().map(operation => operation.route);
		let known = usages.get(key);
		if (known?.routes !== routes.join('\n')) {
			usages.set(key, known = { routes: routes.join('\n') });
			known.done = scan(routes, key).then(found => {
				known.found = found;
				lensesChanged.fire();
			}, error => console.error(`API Contract: ${error.stack ?? error}`));
		}
		return known;
	}

	const lens = (line, title, command, args) => new vscode.CodeLens(new vscode.Range(line, 0, line, 0), { title, command: command ? CMD(command) : '', arguments: args });

	async function codeLenses(document) {
		if (!isApi(document)) {
			return [];
		}
		const result = await analysisOf(document);
		const out = [];
		if (result.changes || result.note) {
			const title = result.changes ? `$(${result.changes.some(change => change.level === 'breaking') ? 'warning' : 'check'}) ${headline(result.changes)} · Compare API with Base` : result.note;
			out.push(lens(0, title, result.changes ? 'compare' : undefined, [document.uri]));
		}
		// A quick scan is waited for, so the lenses appear complete; a slow one redraws them when it ends.
		const uses = usagesOf(result);
		let timer;
		await Promise.race([uses.done, new Promise(resolve => timer = setTimeout(resolve, 1500))]);
		clearTimeout(timer);
		for (const operation of result.bundle.operations()) {
			if (operation.file !== result.entry) {
				continue;
			}
			const args = [document.uri, operation.route, operation.method];
			out.push(lens(operation.at.line, '$(play) Send Request', 'sendRequest', args));
			const found = literals(operation.route) && uses.found?.get(operation.route);
			if (found) {
				const title = found.length ? `Used in ${found.length} ${found.length === 1 ? 'file' : 'files'}` : 'No use found';
				out.push(lens(operation.at.line, title, found.length ? 'showUsages' : undefined, [operation.route, found]));
			}
		}
		return out;
	}

	async function open(uri, line) {
		const document = await vscode.workspace.openTextDocument(uri);
		await vscode.window.showTextDocument(document, { selection: new vscode.Range(line, 0, line, 0) });
	}

	async function showUsages(route, found) {
		const picked = await vscode.window.showQuickPick(found.map(use => ({ label: vscode.workspace.asRelativePath(use.uri), description: `line ${use.line + 1}`, use })), { title: `Uses of ${route}`, matchOnDescription: true });
		if (picked) {
			await open(picked.use.uri, picked.use.line);
		}
	}

	/** Opens the request of an operation: one already written, else a new untitled one. Never sends. */
	async function sendRequest(uri, route, method) {
		const result = await analysisOf(await vscode.workspace.openTextDocument(uri));
		const operation = result.bundle.operations().find(candidate => candidate.route === route && candidate.method === method);
		if (!operation) {
			return;
		}
		const verb = `${method.toUpperCase()} `;
		const parts = literals(route);
		const lineOf = content => content.split('\n').findIndex(line => line.startsWith(verb) && parts && find(line, parts) >= 0);
		const marker = `# @name ${nameOf(operation)}`;
		for (const document of vscode.workspace.textDocuments) {
			if (document.languageId !== 'http') {
				continue;
			}
			const lines = document.getText().split('\n');
			const at = lines.findIndex(line => line.trimEnd() === marker);
			const line = at >= 0 ? at : lineOf(document.getText());
			if (line >= 0) {
				await vscode.window.showTextDocument(document, { selection: new vscode.Range(line, 0, line, 0) });
				return;
			}
		}
		for (const file of parts ? await vscode.workspace.findFiles('**/*.{http,rest}', EXCLUDE, 100) : []) {
			const line = lineOf(await readBounded(rootOf(file).root, file.fsPath, MAX_SOURCE) ?? '');
			if (line >= 0) {
				return open(file, line);
			}
		}
		const request = requestText(result.bundle, operation);
		const document = await vscode.workspace.openTextDocument({ language: 'http', content: request.text });
		await vscode.window.showTextDocument(document);
	}

	async function pick() {
		const active = vscode.window.activeTextEditor?.document;
		if (active && isApi(active)) {
			return active.uri;
		}
		let uris = [];
		if (vscode.workspace.isTrusted) {
			bases = new Map();
			for (const folder of vscode.workspace.workspaceFolders ?? []) {
				uris.push(...await changedSpecs(folder.uri.fsPath));
			}
			// All of them go to Problems, without being opened.
			for (const uri of uris.slice(0, MAX_CLOSED)) {
				await check(uri);
			}
		}
		if (!uris.length) {
			uris = await specFiles();
		}
		const found = uris.map(uri => ({ label: vscode.workspace.asRelativePath(uri), uri }));
		if (!found.length) {
			vscode.window.showInformationMessage('No OpenAPI or Swagger file was found in the folder.');
			return;
		}
		return found.length === 1 ? found[0].uri : (await vscode.window.showQuickPick(found, { title: 'Compare API with Base' }))?.uri;
	}

	async function compareCommand(argument) {
		const uri = argument?.fsPath ? argument : await pick();
		if (!uri) {
			return;
		}
		if (!vscode.workspace.isTrusted) {
			vscode.window.showWarningMessage('Trust the folder to compare the API with the base: it runs git.');
			return;
		}
		bases = new Map();
		analyses.delete(uri.fsPath);
		const result = openDocument(uri.fsPath) ? await analysisOf(openDocument(uri.fsPath)) : await analyze(uri);
		if (!result.changes) {
			say.showInformationMessage(result.note ?? 'This file is not an OpenAPI or Swagger description.');
			return;
		}
		const report = vscode.Uri.from({ scheme: SCHEME, path: `/${result.entry}.changes.md` });
		const note = result.note ? `\n${result.note}\n` : '';
		reports.set(report.path, markdown(result.entry, result.base.label, result.changes) + note);
		reportChanged.fire(report);
		await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(report));
	}

	async function copyReport() {
		const active = vscode.window.activeTextEditor?.document;
		if (active?.uri.scheme === SCHEME) {
			await vscode.env.clipboard.writeText(active.getText());
			vscode.window.setStatusBarMessage('Copied the API comparison', 3000);
		}
	}

	/** The `$ref` under the cursor and what it points at. */
	async function reference(document, position) {
		if (!isApi(document) || !document.lineAt(position.line).text.includes('$ref')) {
			return;
		}
		const result = await analysisOf(document);
		return referenceIn(result, result.entry, position);
	}

	function referenceIn(result, file, position) {
		const root = result.bundle.files.get(file)?.root;
		let hit;
		if (root) {
			refsOf(root, (node, ref) => {
				if (!hit && node.line === position.line && position.character <= node.endColumn) {
					hit = { ref, result, node, target: result.bundle.step(ref, file) };
				}
			});
		}
		return hit;
	}

	/** A file reached by `$ref` need not look like a description: find the description that reads it. */
	async function anyReference(document, position) {
		if (isApi(document)) {
			return reference(document, position);
		}
		for (const result of shown.values()) {
			const file = [...result.bundle.files.keys()].find(name => path.join(result.folder, name) === document.uri.fsPath);
			if (file) {
				return referenceIn(result, file, position);
			}
		}
	}

	async function definition(document, position) {
		const hit = await anyReference(document, position);
		if (hit?.target.node) {
			const at = hit.target.key;
			return new vscode.Location(vscode.Uri.file(path.join(hit.result.folder, hit.target.file)), new vscode.Position(at.line, at.column));
		}
	}

	async function hover(document, position) {
		const hit = await anyReference(document, position);
		if (!hit) {
			return;
		}
		const markdownText = new vscode.MarkdownString();
		if (hit.target.remote) {
			markdownText.appendText('A remote reference: nothing is fetched.');
		} else if (hit.target.broken) {
			markdownText.appendText(hit.target.broken);
		} else {
			const content = await readWorking(hit.result.folder, rootOf(hit.result.uri).root)(hit.target.file) ?? '';
			const lines = content.split('\n').slice(hit.target.key.line, Math.min(hit.target.node.endLine + 1, hit.target.key.line + 24));
			markdownText.appendCodeblock(lines.map(line => line.slice(0, 160)).join('\n'), /^\s*\{/.test(content) ? 'json' : 'yaml');
		}
		return new vscode.Hover(markdownText);
	}

	async function symbols(document) {
		if (!isApi(document)) {
			return [];
		}
		const result = await analysisOf(document);
		return result.bundle.operations().filter(operation => operation.file === result.entry).map(operation => {
			const at = new vscode.Range(operation.at.line, operation.at.column, operation.node.endLine, operation.node.endColumn);
			const selection = new vscode.Range(operation.at.line, operation.at.column, operation.at.line, operation.at.endColumn);
			return new vscode.DocumentSymbol(`${operation.method.toUpperCase()} ${operation.route}`, text(operation.node, 'summary') ?? text(operation.node, 'operationId') ?? '', get(operation.node, 'deprecated')?.value === true ? vscode.SymbolKind.Null : vscode.SymbolKind.Method, at, selection);
		});
	}

	const watcher = vscode.workspace.createFileSystemWatcher(SPECS);
	context.subscriptions.push(
		watcher,
		watcher.onDidChange(onDisk),
		watcher.onDidCreate(onDisk),
		watcher.onDidDelete(onDisk),
		diagnostics,
		lensesChanged,
		reportChanged,
		{ dispose: () => timers.forEach(clearTimeout) },
		vscode.commands.registerCommand(CMD('compare'), compareCommand),
		vscode.commands.registerCommand(CMD('copyReport'), copyReport),
		vscode.commands.registerCommand(CMD('sendRequest'), sendRequest),
		vscode.commands.registerCommand(CMD('showUsages'), showUsages),
		vscode.workspace.registerTextDocumentContentProvider(SCHEME, { onDidChange: reportChanged.event, provideTextDocumentContent: uri => reports.get(uri.path) ?? 'Run Compare API with Base again.\n' }),
		vscode.languages.registerCodeLensProvider(SELECTOR, { onDidChangeCodeLenses: lensesChanged.event, provideCodeLenses: codeLenses }),
		vscode.languages.registerDocumentSymbolProvider(SELECTOR, { provideDocumentSymbols: symbols }, { label: 'API Contract' }),
		vscode.languages.registerDefinitionProvider(SELECTOR, { provideDefinition: definition }),
		vscode.languages.registerHoverProvider(SELECTOR, { provideHover: hover }),
		vscode.workspace.onDidOpenTextDocument(document => changed(document, 100)),
		vscode.workspace.onDidChangeTextDocument(event => changed(event.document, 500)),
		vscode.workspace.onDidSaveTextDocument(document => {
			bases = new Map();
			analyses.delete(document.uri.fsPath);
			changed(document, 100);
		}),
		vscode.workspace.onDidCloseTextDocument(close),
		vscode.workspace.onDidGrantWorkspaceTrust(() => {
			analyses.clear();
			vscode.workspace.textDocuments.forEach(document => changed(document, 100));
		}),
	);
	vscode.workspace.textDocuments.forEach(document => changed(document, 100));
	return { brief };
};
