'use strict';
const path = require('node:path');
const { stat } = require('node:fs/promises');
const git = require('./lib/git');
const size = require('./lib/size');
const { check, identify } = require('./lib/check');
const { RULES } = require('./lib/explain');
const { regular } = require('./lib/project');
const { guarded } = require('../agent-workspace/lib/notify');

const SOURCE = 'Migration Safety';
const DATABASES = 'rscode.databases';
const AGENT = '_isle.databases.agent';

exports.activate = (context, vscode = require('vscode')) => {
	const say = guarded(vscode.window);
	const { workspace, window, languages, commands } = vscode;
	const collection = languages.createDiagnosticCollection('migration-safety');
	const results = new Map();
	const sizes = new Map();
	const pending = new Map();
	const cache = new Map();
	// Checked by the command and never shown: the editor closing them later must not empty Problems.
	const listed = new Set();

	const settings = uri => {
		const config = workspace.getConfiguration('rscode.migrationSafety', uri);
		return {
			enabled: config.get('enabled', true),
			dialect: config.get('dialect', 'auto'),
			versions: { postgresql: config.get('postgresqlVersion', '15'), mariadb: config.get('mariadbVersion', '10.11') },
			globs: config.get('globs', []),
			disabled: config.get('disabledRules', []),
			maxBytes: config.get('maxFileSizeKB', 1024) * 1024,
		};
	};
	const root = uri => uri.scheme === 'file' ? workspace.getWorkspaceFolder(uri)?.uri.fsPath ?? path.dirname(uri.fsPath) : undefined;

	const forget = uri => {
		const key = uri.toString();
		pending.get(key)?.controller.abort();
		clearTimeout(pending.get(key)?.timer);
		pending.delete(key);
		results.delete(key);
		collection.delete(uri);
	};

	const publish = (document, result) => {
		results.set(document.uri.toString(), { ...result, version: document.version });
		collection.set(document.uri, result.findings.map(finding => {
			const range = new vscode.Range(document.positionAt(finding.start), document.positionAt(finding.end));
			const severity = finding.severity === 'warning' ? vscode.DiagnosticSeverity.Warning
				: finding.severity === 'hint' ? vscode.DiagnosticSeverity.Hint : vscode.DiagnosticSeverity.Information;
			const diagnostic = new vscode.Diagnostic(range, finding.message, severity);
			diagnostic.source = SOURCE;
			diagnostic.code = finding.rule;
			return diagnostic;
		}));
	};

	const run = async (document, signal) => {
		const folder = root(document.uri);
		const options = settings(document.uri);
		if (!folder || !options.enabled) return forget(document.uri);
		const text = document.getText();
		if (text.length > options.maxBytes) return forget(document.uri);
		const version = document.version;
		const result = await check({ ...options, root: folder, file: document.uri.fsPath, text, trusted: workspace.isTrusted, signal, cache });
		if (signal.aborted || document.version !== version) return;
		if (result) publish(document, result);
		else forget(document.uri);
	};

	const schedule = (document, delay) => {
		if (document.uri.scheme !== 'file' || !/\.sql$/i.test(document.uri.fsPath)) return;
		const key = document.uri.toString();
		pending.get(key)?.controller.abort();
		clearTimeout(pending.get(key)?.timer);
		const controller = new AbortController();
		const timer = setTimeout(() => {
			run(document, controller.signal).catch(error => console.error('Migration Safety:', error.message));
		}, delay);
		pending.set(key, { controller, timer });
	};
	const recheck = () => workspace.textDocuments.forEach(document => schedule(document, 300));

	const findingsAt = (document, range) => {
		const result = results.get(document.uri.toString());
		if (!result || result.version !== document.version) return [];
		return result.findings.filter(f => range.intersection(new vscode.Range(document.positionAt(f.start), document.positionAt(f.end))));
	};

	const hover = {
		provideHover(document, position) {
			const found = findingsAt(document, new vscode.Range(position, position));
			if (!found.length) return undefined;
			return new vscode.Hover(found.map(finding => {
				const rule = RULES[finding.rule];
				const text = new vscode.MarkdownString();
				text.appendMarkdown(`**${rule.title}** \`${finding.rule}\`\n\n`);
				for (const [label, value] of [['Why', rule.lock], ['Versions', rule.version], ['Safe way', rule.safe]]) {
					text.appendMarkdown(`*${label}.* `);
					text.appendText(value);
					text.appendMarkdown('\n\n');
				}
				if (finding.noLockTimeout) {
					text.appendText(`Also: ${RULES['lock-timeout'].safe}`);
					text.appendMarkdown('\n\n');
				}
				const measured = sizes.get(`${document.uri}\n${finding.table}`);
				if (measured) text.appendText(measured);
				return text;
			}));
		},
	};

	const actions = {
		provideCodeActions(document, range) {
			const result = results.get(document.uri.toString());
			const list = [];
			const offered = new Set();
			for (const finding of findingsAt(document, range)) {
				if (finding.fix) {
					const action = new vscode.CodeAction(finding.fix.title, vscode.CodeActionKind.QuickFix);
					action.edit = new vscode.WorkspaceEdit();
					for (const edit of finding.fix.edits) {
						action.edit.replace(document.uri, new vscode.Range(document.positionAt(edit.start), document.positionAt(edit.end)), edit.text);
					}
					action.isPreferred = true;
					list.push(action);
				}
				if (finding.table && size.ENGINES[result.dialect] && !offered.has(finding.table) && vscode.extensions.getExtension(DATABASES)) {
					offered.add(finding.table);
					const action = new vscode.CodeAction(`Check the Size of ${finding.table}`, vscode.CodeActionKind.QuickFix);
					action.command = { command: 'rscode.migrationSafety.checkTableSize', title: action.title, arguments: [document.uri, finding.table, result.dialect] };
					list.push(action);
				}
				if (finding.rule !== 'allow-without-reason') {
					const action = new vscode.CodeAction(`Allow ${finding.rule} Here…`, vscode.CodeActionKind.QuickFix);
					action.command = { command: 'rscode.migrationSafety.allow', title: action.title, arguments: [document.uri, document.positionAt(finding.start).line, finding.rule] };
					list.push(action);
				}
			}
			return list;
		},
	};

	const allow = async (uri, line, rule) => {
		const reason = await window.showInputBox({ title: `Allow ${rule}`, prompt: 'Why is this safe? The reason is written beside the statement.', validateInput: value => value.trim() ? undefined : 'Write a reason.' });
		if (!reason?.trim()) return;
		const document = await workspace.openTextDocument(uri);
		const indent = /^\s*/.exec(document.lineAt(line).text)[0];
		const edit = new vscode.WorkspaceEdit();
		edit.insert(uri, new vscode.Position(line, 0), `${indent}-- islecode: allow ${rule} ${reason.trim().replace(/\s+/g, ' ')}\n`);
		await workspace.applyEdit(edit);
	};

	const checkTableSize = async (uri, table, dialect) => {
		const call = async request => {
			const answer = await commands.executeCommand(AGENT, request);
			if (!answer || answer.error) throw new Error(answer?.error ?? 'Databases did not answer.');
			return answer;
		};
		try {
			const sources = (await call({ type: 'sources' })).sources.filter(s => size.ENGINES[dialect].includes(s.engine));
			if (!sources.length) return void say.showInformationMessage('Connect this project\'s database in Databases, then run the check again.');
			const source = sources.length === 1 ? sources[0]
				: (await window.showQuickPick(sources.map(s => ({ label: s.name, description: s.engine, source: s })), { title: `Check the Size of ${table}` }))?.source;
			if (!source) return;
			const text = size.query(source.engine, table);
			if (!text) return void window.showWarningMessage('This table name cannot be looked up.');
			const message = size.describe(table, source.name, await call({ type: 'query', source: source.id, text, limit: 1 }));
			sizes.set(`${uri}\n${table}`, message);
			say.showInformationMessage(message);
		} catch (error) {
			say.showWarningMessage(`The size check failed: ${error.message}`);
		}
	};

	const checkNew = () => window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Checking new migrations', cancellable: true }, async (_, token) => {
		if (!workspace.isTrusted) return void window.showInformationMessage('Trust the workspace to compare its migrations with the default branch.');
		const controller = new AbortController();
		token.onCancellationRequested(() => controller.abort());
		let checked = 0;
		let warnings = 0;
		let notes = 0;
		for (const folder of workspace.workspaceFolders ?? []) {
			const cwd = folder.uri.fsPath;
			const files = await git.changed(cwd, await git.defaultBranch(cwd, controller.signal), controller.signal);
			for (const relative of files ?? []) {
				if (controller.signal.aborted || checked >= 200) break;
				const uri = vscode.Uri.file(path.join(cwd, relative));
				const options = settings(uri);
				const real = await regular(cwd, uri.fsPath);
				if (!options.enabled || !real || (await stat(real)).size > options.maxBytes) continue;
				if (!await identify(cwd, uri.fsPath, '', { globs: options.globs, cache })) continue;
				const document = await workspace.openTextDocument(uri);
				listed.add(uri.toString());
				await run(document, controller.signal);
				const findings = results.get(uri.toString())?.findings ?? [];
				checked++;
				warnings += findings.filter(f => f.severity === 'warning').length;
				notes += findings.filter(f => f.severity === 'information').length;
			}
		}
		if (controller.signal.aborted) return;
		if (!checked) return void window.showInformationMessage('No new or changed migrations in this workspace.');
		const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
		say.showInformationMessage(`Checked ${count(checked, 'migration')}: ${count(warnings, 'warning')}, ${count(notes, 'note')}.`);
		if (warnings + notes) await commands.executeCommand('workbench.actions.view.problems');
	});

	// By pattern too: a .sql file may carry another language id.
	const selector = [{ language: 'sql', scheme: 'file' }, { scheme: 'file', pattern: '**/*.sql' }];
	const watcher = workspace.createFileSystemWatcher('**/*.{sql,conf,toml}');
	const changed = () => { cache.clear(); recheck(); };
	context.subscriptions.push(
		collection, watcher,
		watcher.onDidCreate(changed), watcher.onDidChange(changed),
		watcher.onDidDelete(uri => { listed.delete(uri.toString()); forget(uri); changed(); }),
		workspace.onDidOpenTextDocument(document => schedule(document, 0)),
		workspace.onDidChangeTextDocument(({ document, contentChanges }) => contentChanges.length && schedule(document, 400)),
		workspace.onDidSaveTextDocument(document => schedule(document, 0)),
		workspace.onDidCloseTextDocument(document => listed.has(document.uri.toString()) || forget(document.uri)),
		workspace.onDidChangeConfiguration(e => e.affectsConfiguration('rscode.migrationSafety') && changed()),
		workspace.onDidGrantWorkspaceTrust(changed),
		languages.registerHoverProvider(selector, hover),
		languages.registerCodeActionsProvider(selector, actions, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
		commands.registerCommand('rscode.migrationSafety.checkNew', checkNew),
		commands.registerCommand('rscode.migrationSafety.allow', allow),
		commands.registerCommand('rscode.migrationSafety.checkTableSize', checkTableSize),
		{ dispose: () => pending.forEach(p => { clearTimeout(p.timer); p.controller.abort(); }) },
	);
	workspace.textDocuments.forEach(document => schedule(document, 0));
	// Read-only, for Pull Request Brief.
	return {
		brief: (folder, options) => require('./lib/brief').brief(folder, { settings: file => settings(vscode.Uri.file(file)), ...options }),
	};
};
