'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

test('activate publishes diagnostics, explains them and offers fixes', async t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'migsafety-ext-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const file = path.join(root, 'supabase/migrations/1_a.sql');
	const text = 'DROP TABLE users;\n';
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);

	class Position { constructor(line, character) { Object.assign(this, { line, character }); } }
	class Range {
		constructor(start, end) { Object.assign(this, { start, end }); }
		intersection(other) { return this.start.character <= other.end.character && other.start.character <= this.end.character ? this : undefined; }
	}
	class Markdown { value = ''; appendMarkdown(v) { this.value += v; } appendText(v) { this.value += v; } }
	const published = Promise.withResolvers();
	const providers = {};
	const registered = [];
	const uri = { scheme: 'file', fsPath: file, toString: () => `file://${file}` };
	const document = { uri, version: 1, getText: () => text, positionAt: offset => new Position(0, offset) };
	const event = () => ({ dispose() {} });
	const fake = {
		Position, Range, MarkdownString: Markdown,
		Hover: class { constructor(contents) { this.contents = contents; } },
		Diagnostic: class { constructor(range, message, severity) { Object.assign(this, { range, message, severity }); } },
		DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
		CodeAction: class { constructor(title, kind) { Object.assign(this, { title, kind }); } },
		CodeActionKind: { QuickFix: 'quickfix' },
		WorkspaceEdit: class { edits = []; replace(...edit) { this.edits.push(edit); } },
		languages: {
			createDiagnosticCollection: () => ({ set: (u, list) => published.resolve(list), delete() {}, dispose() {} }),
			registerHoverProvider: (_, provider) => (providers.hover = provider, event()),
			registerCodeActionsProvider: (_, provider) => (providers.actions = provider, event()),
		},
		workspace: {
			isTrusted: false,
			textDocuments: [document],
			getConfiguration: () => ({ get: (_, fallback) => fallback }),
			getWorkspaceFolder: () => ({ uri: { fsPath: root } }),
			createFileSystemWatcher: () => ({ onDidCreate: event, onDidChange: event, onDidDelete: event, dispose() {} }),
			onDidOpenTextDocument: event, onDidChangeTextDocument: event, onDidSaveTextDocument: event,
			onDidCloseTextDocument: event, onDidChangeConfiguration: event, onDidGrantWorkspaceTrust: event,
		},
		window: {},
		commands: { registerCommand: id => (registered.push(id), event()) },
		extensions: { getExtension: () => ({}) },
	};
	const load = Module._load;
	Module._load = function (request, ...rest) { return request === 'vscode' ? fake : load.call(this, request, ...rest); };
	t.after(() => { Module._load = load; });
	const context = { subscriptions: [] };
	require('../extension').activate(context);
	t.after(() => context.subscriptions.forEach(s => s.dispose()));

	const diagnostics = await published.promise;
	assert.deepStrictEqual(diagnostics.map(d => [d.code, d.severity]).sort(), [['drop', 1], ['lock-timeout', 2]]);
	const manifest = require('../package.json');
	assert.deepStrictEqual(registered.sort(), manifest.contributes.commands.map(c => c.command).sort());
	const hover = providers.hover.provideHover(document, new Position(0, 0));
	assert.match(hover.contents.map(c => c.value).join(), /Data Dropped[\s\S]*Safe way/);
	const titles = providers.actions.provideCodeActions(document, new Range(new Position(0, 0), new Position(0, 1))).map(a => a.title);
	assert.ok(titles.includes('Allow drop Here…'));
	assert.ok(titles.includes('Check the Size of users'));
	assert.ok(titles.includes('Set lock_timeout Before This Statement'));
});
