'use strict';
// Translations: what code asks for, what each locale has, and the way to close the gap.
const { notify, plain } = require('../agent-workspace/lib/notify');
const path = require('node:path');
const { load, inside, EXCLUDE } = require('./lib/workspace');
const { problems, lookup, unknownKey, missingLocales, syntaxOf } = require('./lib/catalog');
const { write } = require('./lib/formats');
const usages = require('./lib/usages');
const agent = require('./lib/agent');
const extract = require('./lib/extract');

const QUIET = 800;
const COMPLETIONS = 2000;
const short = (text, length = 60) => text.length > length ? `${text.slice(0, length - 1)}…` : text;
const textOf = entry => entry.forms ? Object.entries(entry.forms).map(([category, value]) => `${category}: ${value}`).join(' · ') : entry.value;
const shownKey = key => key.replace('\u0004', ' | ');

exports.activate = (context, vscode = require('vscode')) => {
	const cache = new Map();
	const parsed = new Map();
	const listed = new Map();
	const diagnostics = vscode.languages.createDiagnosticCollection('translations');
	const changed = new vscode.EventEmitter();
	let projects = [];
	let loading;
	let stale = true;
	let timer;
	let watching = false;

	const config = () => vscode.workspace.getConfiguration('rscode.translations');
	const folders = () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file').slice(0, 4);
	const openDocument = file => vscode.workspace.textDocuments.find(document => document.uri.scheme === 'file' && document.uri.fsPath === file);
	const overlay = file => {
		const document = openDocument(file);
		return document?.isDirty ? document.getText() : undefined;
	};

	async function scan() {
		const found = [];
		for (const folder of folders()) {
			// The lists hold until a file appears or goes: typing does not search the folder again.
			const list = async (pattern, limit) => {
				const id = `${folder.uri.fsPath}\n${pattern}`;
				let found = listed.get(id);
				if (!found) {
					found = (await vscode.workspace.findFiles(new vscode.RelativePattern(folder, pattern), EXCLUDE, limit))
						.map(uri => path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/')).sort();
					if (watching) {
						listed.set(id, found);
					}
				}
				return found;
			};
			const project = await load(folder.uri.fsPath, { list, overlay, source: config().get('sourceLocale') || undefined, cache, parsed });
			if (project) {
				found.push(project);
			}
		}
		projects = found;
		publish();
		if (projects.length) {
			watch();
		}
		changed.fire();
	}

	/** The model, read again only after a change; one read at a time. */
	function ensure() {
		if (stale && !loading) {
			stale = false;
			loading = scan().catch(error => {
				stale = true;
				console.error('Translations', error);
			}).finally(() => {
				loading = undefined;
			});
		}
		return loading ?? Promise.resolve();
	}

	function publish() {
		const byFile = new Map();
		const add = (root, file, range, problem) => {
			const uri = path.join(root, file);
			const diagnostic = new vscode.Diagnostic(range, problem.message, problem.severity === 'hint' ? vscode.DiagnosticSeverity.Hint : vscode.DiagnosticSeverity.Warning);
			diagnostic.source = 'Translations';
			diagnostic.code = problem.code;
			if (problem.code === 'unused') {
				diagnostic.tags = [vscode.DiagnosticTag.Unnecessary];
			}
			(byFile.get(uri) ?? byFile.set(uri, []).get(uri)).push(diagnostic);
		};
		for (const project of projects) {
			for (const catalog of project.catalogs) {
				for (const problem of problems(catalog, project.reached)) {
					add(project.root, problem.file, new vscode.Range(problem.line, 0, problem.line, 1000), problem);
				}
				for (const error of catalog.errors) {
					add(project.root, error.file, new vscode.Range(0, 0, 0, 1000), { message: 'Translations could not read this file.', severity: 'warning', code: 'syntax' });
				}
			}
			for (const [file, found] of project.scans) {
				let position;
				for (const use of found.uses) {
					if (unknownKey(project.catalogs, use, found.partial)) {
						position ??= positions(found.text);
						const [line, column] = position(use.offset);
						add(project.root, file, new vscode.Range(line, column, line, column + use.length), { message: `No locale has the key ${use.key}.`, severity: 'warning', code: 'unknown' });
					}
				}
			}
		}
		diagnostics.clear();
		for (const [file, list] of byFile) {
			diagnostics.set(vscode.Uri.file(file), list);
		}
	}

	function positions(text) {
		const starts = [0];
		for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) {
			starts.push(at + 1);
		}
		return offset => {
			let low = 0;
			let high = starts.length - 1;
			while (low < high) {
				const middle = (low + high + 1) >> 1;
				if (starts[middle] <= offset) {
					low = middle;
				} else {
					high = middle - 1;
				}
			}
			return [low, offset - starts[low]];
		};
	}

	function schedule() {
		stale = true;
		clearTimeout(timer);
		timer = setTimeout(() => void ensure(), QUIET);
	}

	function watch() {
		if (watching) {
			return;
		}
		watching = true;
		const relevant = uri => uri.scheme === 'file' && !/[\\/](?:node_modules|\.git|dist|build|target|DerivedData)[\\/]/.test(uri.fsPath) && (usages.CODE.test(uri.fsPath) || /\.(?:json|arb|xcstrings|strings|po|pot|ya?ml)$/.test(uri.fsPath));
		const touched = uri => relevant(uri) && schedule();
		const watcher = vscode.workspace.createFileSystemWatcher('**/*.{js,mjs,cjs,ts,jsx,tsx,vue,svelte,astro,rb,erb,haml,slim,php,py,dart,kt,java,swift,m,mm,xml,html,json,arb,xcstrings,strings,po,pot,yml,yaml}');
		context.subscriptions.push(watcher, watcher.onDidChange(touched), watcher.onDidCreate(uri => (listed.clear(), touched(uri))), watcher.onDidDelete(uri => (listed.clear(), touched(uri))),
			vscode.workspace.onDidChangeTextDocument(event => event.contentChanges.length && touched(event.document.uri)));
	}

	/** The project of a document and its path in it. */
	function at(document) {
		if (document.uri.scheme !== 'file') {
			return undefined;
		}
		const project = projects.find(item => document.uri.fsPath.startsWith(item.root + path.sep));
		return project && { project, file: path.relative(project.root, document.uri.fsPath).split(path.sep).join('/') };
	}

	async function useAt(document, position) {
		await ensure();
		const here = at(document);
		if (!here) {
			return undefined;
		}
		const offset = document.offsetAt(position);
		const use = usages.scan(here.file, document.getText()).uses.find(item => offset >= item.offset && offset <= item.offset + item.length);
		const found = use ? lookup(here.project.catalogs, use.key, use.kinds) : [];
		return found.length ? { ...here, use, found, range: new vscode.Range(document.positionAt(use.offset), document.positionAt(use.offset + use.length)) } : undefined;
	}

	const selector = { scheme: 'file' };

	const hover = {
		async provideHover(document, position) {
			const here = await useAt(document, position);
			if (!here) {
				return undefined;
			}
			const markdown = new vscode.MarkdownString();
			for (const { catalog, row } of here.found.slice(0, 3)) {
				markdown.appendMarkdown('**');
				markdown.appendText(`${shownKey(here.use.key)}  ${catalog.id}`);
				markdown.appendMarkdown('**\n\n');
				for (const locale of catalog.locales.slice(0, 40)) {
					const entry = row.get(locale);
					markdown.appendText(locale);
					markdown.appendMarkdown(' ');
					if (entry && (entry.value || entry.forms)) {
						markdown.appendText(short(textOf(entry), 200));
					} else {
						markdown.appendMarkdown('_Missing_');
					}
					markdown.appendMarkdown('  \n');
				}
			}
			return new vscode.Hover(markdown, here.range);
		},
	};

	const definition = {
		async provideDefinition(document, position) {
			const here = await useAt(document, position);
			return here?.found.flatMap(({ catalog, row }) => {
				const entry = row.get(catalog.source) ?? row.values().next().value;
				return [new vscode.Location(vscode.Uri.file(path.join(here.project.root, entry.file)), new vscode.Position(entry.line, 0))];
			});
		},
	};

	const completion = {
		async provideCompletionItems(document, position) {
			const before = document.lineAt(position.line).text.slice(0, position.character);
			const typed = /(?:(?:\$tc?|\bt|\bformatMessage\(\{\s{0,8}id:|i18nKey=|<FormattedMessage\s{1,8}id=|NSLocalizedString|localized:)\(?\s{0,8}["'`]|R\.(?:string|plurals)\.|@(?:string|plurals)\/|\bl10n\.|AppLocalizations\.of\(context\)[!?]?\.)([\w.:-]{0,200})$/.exec(before);
			if (!typed) {
				return undefined;
			}
			await ensure();
			const here = at(document);
			const kinds = extract.kindsOf(`/${here?.file}`);
			const range = new vscode.Range(position.line, position.character - typed[1].length, position.line, position.character);
			const quote = before[before.length - typed[1].length - 1];
			const items = [];
			for (const catalog of here?.project.catalogs ?? []) {
				if (!kinds.includes(catalog.kind)) {
					continue;
				}
				for (const [key, row] of catalog.keys) {
					if (items.length >= COMPLETIONS) {
						return new vscode.CompletionList(items, true);
					}
					if (!extract.completable(key, catalog.kind, quote)) {
						continue;
					}
					const item = new vscode.CompletionItem(key, vscode.CompletionItemKind.Constant);
					item.range = range;
					item.detail = short(textOf(row.get(catalog.source) ?? row.values().next().value));
					items.push(item);
				}
			}
			return new vscode.CompletionList(items, false);
		},
	};

	const inlay = {
		onDidChangeInlayHints: changed.event,
		async provideInlayHints(document, range) {
			if (!config().get('inlayHints')) {
				return [];
			}
			await ensure();
			const here = at(document);
			if (!here) {
				return [];
			}
			const from = document.offsetAt(range.start);
			const to = document.offsetAt(range.end);
			return usages.scan(here.file, document.getText()).uses.filter(use => use.offset >= from && use.offset <= to).slice(0, 500).flatMap(use => {
				const [found] = lookup(here.project.catalogs, use.key, use.kinds);
				const entry = found?.row.get(found.catalog.source);
				if (!entry) {
					return [];
				}
				const hint = new vscode.InlayHint(document.positionAt(use.offset + use.length + 1), short(textOf(entry), 40));
				hint.paddingLeft = true;
				return [hint];
			});
		},
	};

	const actions = {
		async provideCodeActions(document, range) {
			const file = document.uri.fsPath.split(path.sep).join('/');
			const kinds = extract.kindsOf(file);
			if (!kinds.length || range.start.line !== range.end.line || !extract.stringAt(file, document.lineAt(range.start.line).text, range.start.character)) {
				return [];
			}
			await ensure();
			if (!at(document)?.project.catalogs.some(catalog => kinds.includes(catalog.kind))) {
				return [];
			}
			const action = new vscode.CodeAction('Extract to Translations', vscode.CodeActionKind.RefactorExtract);
			action.command = { command: 'rscode.translations.extract', title: 'Extract to Translations', arguments: [document.uri, range.start] };
			return [action];
		},
	};

	async function extractAt(uri, position) {
		const editor = vscode.window.activeTextEditor;
		const document = uri ? await vscode.workspace.openTextDocument(uri) : editor?.document;
		position ??= editor?.selection.active;
		if (!document || !position) {
			return;
		}
		await ensure();
		const here = at(document);
		const file = document.uri.fsPath.split(path.sep).join('/');
		const found = extract.stringAt(file, document.lineAt(position.line).text, position.character);
		const kinds = extract.kindsOf(file);
		// The catalogs sharing the longest path with the file come first.
		const shared = id => {
			let n = 0;
			while (n < id.length && id[n] === here.file[n]) {
				n++;
			}
			return n;
		};
		const catalogs = (here?.project.catalogs ?? []).filter(catalog => kinds.includes(catalog.kind))
			.sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind) || shared(b.id) - shared(a.id));
		if (!found || !catalogs.length) {
			void notify(vscode.window, 'Information', 'Put the cursor in a text of a file whose project has translations.');
			return;
		}
		let catalog = catalogs[0];
		const near = catalogs.filter(item => item.kind === catalog.kind && shared(item.id) === shared(catalog.id));
		if (near.length > 1) {
			catalog = (await vscode.window.showQuickPick(near.map(item => ({ label: item.namespace ?? item.id, description: item.id, item })), { placeHolder: 'Add the key to which catalog?' }))?.item;
			if (!catalog) {
				return;
			}
		}
		const version = document.version;
		const key = await vscode.window.showInputBox({
			title: 'Extract to Translations',
			prompt: plain(`Key for "${short(found.text)}"`),
			value: extract.suggest(here.file, found.text, catalog),
			validateInput: value => {
				const present = catalog.keys.get(value)?.get(catalog.source);
				return !extract.validKey(catalog.kind, value) ? 'Use letters, digits, underscores and dots as the other keys do.'
					: present && present.value !== found.text ? plain(`This key already says "${short(present.value)}".`) : undefined;
			},
		});
		if (!key || document.version !== version) {
			return;
		}
		const spaced = catalog.namespace && catalog.flavor === 'i18next' && !['translation', 'common'].includes(catalog.namespace) ? `${catalog.namespace}:${key}` : key;
		const edit = new vscode.WorkspaceEdit();
		edit.replace(document.uri, new vscode.Range(position.line, found.start, position.line, found.end), extract.replacement(file, found, spaced, catalog));
		if (!catalog.keys.get(key)?.has(catalog.source)) {
			const target = catalog.files.get(catalog.kind === 'xcstrings' ? '' : catalog.source);
			if (!target) {
				void notify(vscode.window, 'Warning', `${catalog.id} has no file for ${catalog.source}.`);
				return;
			}
			const last = [...catalog.keys].filter(([, row]) => row.has(catalog.source)).map(([name]) => name);
			const siblings = last.filter(name => name.startsWith(key.slice(0, key.lastIndexOf('.') + 1)));
			const change = { key, locale: catalog.source, value: found.text, nested: catalog.nested, after: (siblings.length ? siblings : last).slice(-20).reverse() };
			try {
				await rewrite(edit, here.project.root, target, text => write(text, [change], { kind: catalog.kind, flavor: catalog.flavor, locale: catalog.source }));
			} catch (error) {
				void notify(vscode.window, 'Warning', `Nothing was changed: ${error.message}`);
				return;
			}
		}
		if (!await inside(here.project.root, here.file)) {
			void notify(vscode.window, 'Warning', `Nothing was changed: ${here.file} is a link or leads out of the folder.`);
			return;
		}
		await vscode.workspace.applyEdit(edit);
		schedule();
	}

	/** Replaces only the span that differs, so undo and the cursor stay local. */
	async function rewrite(edit, root, file, change) {
		if (!await inside(root, file)) {
			throw new Error(`${file} is a link or leads out of the folder.`);
		}
		const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, file)));
		const before = document.getText();
		const after = change(before);
		let head = 0;
		while (head < before.length && before[head] === after[head]) {
			head++;
		}
		let tail = 0;
		while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) {
			tail++;
		}
		edit.replace(document.uri, new vscode.Range(document.positionAt(head), document.positionAt(before.length - tail)), after.slice(head, after.length - tail));
	}

	async function fresh() {
		listed.clear();
		stale = true;
		await loading;
		await ensure();
		if (!projects.length) {
			void notify(vscode.window, 'Information', 'No translation files were found in this folder.');
		}
		return projects.length > 0;
	}

	async function choose() {
		if (projects.length < 2) {
			return projects[0];
		}
		return (await vscode.window.showQuickPick(projects.map(project => ({ label: path.basename(project.root), project })), { placeHolder: 'Which folder?' }))?.project;
	}

	/** `{ text, count }` for an agent in at most `bytes`, undefined when there is nothing to do. */
	async function findMissing(bytes = Infinity) {
		if (!await fresh()) {
			return undefined;
		}
		const project = await choose();
		if (!project) {
			return undefined;
		}
		const contextOf = (catalog, key) => {
			const full = catalog.namespace ? `${catalog.namespace}:${key}` : key;
			for (const [file, found] of project.scans) {
				const use = found.uses.find(item => (item.key === key || item.key === full) && item.kinds.includes(catalog.kind));
				if (use) {
					return `${file}:${positions(found.text)(use.offset)[0] + 1}`;
				}
			}
			return undefined;
		};
		let found = agent.copyMissing(project.catalogs, contextOf);
		while (found.count > 1 && Buffer.byteLength(found.text) > bytes) {
			found = agent.copyMissing(project.catalogs, contextOf, found.count >> 1);
		}
		if (!found.count) {
			void notify(vscode.window, 'Information', 'Nothing is missing.');
			return undefined;
		}
		return found;
	}

	async function copyMissing() {
		const found = await findMissing();
		if (found) {
			await vscode.env.clipboard.writeText(found.text);
			void notify(vscode.window, 'Information', `Copied ${found.count} missing translations. Give them to an agent, then run Paste Translations on its answer.`);
		}
	}

	async function sendToAgent() {
		// A chat takes 48 KiB and cuts more at the top, which would break the JSON.
		const found = await findMissing(44 * 1024);
		if (found) {
			await vscode.commands.executeCommand('_isle.agents.attach', {
				label: `Missing Translations (${found.count})`,
				text: found.text,
				draft: 'Translate what is missing in the attached JSON. Answer with the same JSON only, so that I can run Paste Translations on it.',
			});
		}
	}

	async function paste() {
		if (!await fresh()) {
			return;
		}
		const project = await choose();
		if (!project) {
			return;
		}
		let planned;
		try {
			planned = agent.plan(project.catalogs, agent.fromClipboard(await vscode.env.clipboard.readText()));
		} catch (error) {
			void notify(vscode.window, 'Warning', error.message);
			return;
		}
		const { files, rejected, accepted } = planned;
		const refused = rejected.length ? `Not added (${rejected.length}):\n${rejected.slice(0, 12).join('\n')}` : '';
		if (!accepted) {
			void notify(vscode.window, 'Warning', 'No translation could be added.', { modal: true, detail: refused.split('\n') });
			return;
		}
		const detail = [...[...files].slice(0, 12).map(([file, target]) => `${file}: ${target.changes.length}`), ...refused.split('\n')].filter(Boolean);
		if (await notify(vscode.window, 'Information', `Add ${accepted} translations to ${files.size} files?`, { modal: true, detail }, 'Add') !== 'Add') {
			return;
		}
		const edit = new vscode.WorkspaceEdit();
		try {
			for (const [file, target] of files) {
				await rewrite(edit, project.root, file, text => agent.apply(text, target));
			}
		} catch (error) {
			void notify(vscode.window, 'Warning', `Nothing was changed: ${error.message}`);
			return;
		}
		await vscode.workspace.applyEdit(edit);
		schedule();
	}

	async function showMissing() {
		if (!await fresh()) {
			return;
		}
		const items = [];
		for (const project of projects) {
			for (const catalog of project.catalogs) {
				for (const [key, row] of catalog.keys) {
					const missing = missingLocales(catalog, row);
					const entry = row.get(catalog.source) ?? row.values().next().value;
					if (!row.has(catalog.source)) {
						missing.unshift(catalog.source);
					}
					if (missing.length && items.length < 2000) {
						items.push({ label: shownKey(key), description: `Missing in ${missing.join(', ')}`, detail: `${short(textOf(entry), 80)}  —  ${catalog.id}`, project, entry });
					}
				}
			}
		}
		if (!items.length) {
			void notify(vscode.window, 'Information', 'Nothing is missing.');
			return;
		}
		const head = [
			{ label: '$(comment-discussion) Send to Agent', alwaysShow: true, command: sendToAgent },
			{ label: '$(copy) Copy Missing for an Agent', alwaysShow: true, command: copyMissing },
			{ label: '$(clippy) Paste Translations', alwaysShow: true, command: paste },
			{ label: '', kind: vscode.QuickPickItemKind.Separator },
		];
		const picked = await vscode.window.showQuickPick([...head, ...items], { title: `Missing Translations (${items.length})`, placeHolder: 'Open a key in its source file', matchOnDescription: true, matchOnDetail: true });
		if (picked?.command) {
			await picked.command();
		} else if (picked) {
			const { entry, project } = picked;
			await vscode.window.showTextDocument(vscode.Uri.file(path.join(project.root, entry.file)), { selection: new vscode.Range(entry.line, 0, entry.line, 0) });
		}
	}

	context.subscriptions.push(diagnostics, changed, { dispose: () => clearTimeout(timer) },
		vscode.commands.registerCommand('rscode.translations.showMissing', showMissing),
		vscode.commands.registerCommand('rscode.translations.sendToAgent', sendToAgent),
		vscode.commands.registerCommand('rscode.translations.copyMissing', copyMissing),
		vscode.commands.registerCommand('rscode.translations.paste', paste),
		vscode.commands.registerCommand('rscode.translations.extract', extractAt),
		vscode.languages.registerHoverProvider(selector, hover),
		vscode.languages.registerDefinitionProvider(selector, definition),
		vscode.languages.registerCompletionItemProvider(selector, completion, '\'', '"', '`', '.', '/'),
		vscode.languages.registerInlayHintsProvider(selector, inlay),
		vscode.languages.registerCodeActionsProvider(selector, actions, { providedCodeActionKinds: [vscode.CodeActionKind.RefactorExtract] }),
		vscode.workspace.onDidChangeConfiguration(event => event.affectsConfiguration('rscode.translations') && (schedule(), changed.fire())),
		vscode.workspace.onDidChangeWorkspaceFolders(schedule));
	// Problems show once the folder is known to have a setup; a command finds none and says so.
	const started = ensure();
	return { ready: started };
};
