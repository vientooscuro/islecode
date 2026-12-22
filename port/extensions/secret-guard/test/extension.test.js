'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sh, write, repository } = require('./repo');
const { activate } = require('../extension');
const f = require('./fake');

function fake(root) {
	const commands = new Map();
	const seen = { diagnostics: new Map(), messages: [], state: new Map() };
	const event = () => ({ dispose() {} });
	const status = { show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
	const documents = new Map();
	const document = uri => {
		if (!documents.has(uri.fsPath)) {
			let text = fs.readFileSync(uri.fsPath, 'utf8');
			documents.set(uri.fsPath, { uri, isDirty: false, getText: () => text, set: value => (text = value), save: async () => fs.writeFileSync(uri.fsPath, text) });
		}
		return documents.get(uri.fsPath);
	};
	class Range {
		constructor(a, b, c, d) { Object.assign(this, { start: { line: a, character: b }, end: { line: c, character: d } }); }
	}
	const vscode = {
		Range,
		Diagnostic: class { constructor(range, message, severity) { Object.assign(this, { range, message, severity }); } },
		DiagnosticSeverity: { Warning: 1, Information: 2 },
		ThemeColor: class { constructor(id) { this.id = id; } },
		ThemeIcon: class { constructor(id) { this.id = id; } },
		CodeAction: class { constructor(title, kind) { Object.assign(this, { title, kind }); } },
		CodeActionKind: { QuickFix: 'quickfix' },
		StatusBarAlignment: { Left: 1 },
		ProgressLocation: { Notification: 15 },
		Uri: { file: fsPath => ({ fsPath, scheme: 'file' }) },
		WorkspaceEdit: class {
			edits = [];
			replace(uri, range, text) { this.edits.push({ uri, range, text }); }
		},
		languages: {
			createDiagnosticCollection: () => ({ clear: () => seen.diagnostics.clear(), set: (uri, list) => seen.diagnostics.set(uri.fsPath, list), dispose() {} }),
			registerCodeActionsProvider: (selector, provider) => ((seen.actions = provider), { dispose() {} }),
		},
		window: {
			createStatusBarItem: () => status,
			onDidChangeWindowState: event,
			showWarningMessage: async message => void seen.messages.push(message),
			showInformationMessage: async message => void seen.messages.push(message),
			showErrorMessage: async message => void seen.messages.push(message),
			withProgress: async (options, task) => task({}, { onCancellationRequested: event }),
			showQuickPick: async items => void (seen.picks = items),
			createQuickPick: () => {
				const pick = { onDidTriggerItemButton: run => (pick.button = run), onDidAccept: event, onDidHide: event, show: () => (seen.pick = pick), hide() {}, dispose() {} };
				return pick;
			},
		},
		workspace: {
			textDocuments: [],
			workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }],
			getConfiguration: () => ({ inspect: () => undefined, get: (key, fallback) => fallback }),
			createFileSystemWatcher: () => ({ onDidChange: event, onDidCreate: event, onDidDelete: event, dispose() {} }),
			onDidSaveTextDocument: event,
			onDidChangeWorkspaceFolders: event,
			onDidChangeConfiguration: event,
			openTextDocument: async uri => document(uri),
			applyEdit: async edit => {
				for (const { uri, range, text } of [...edit.edits].reverse()) {
					const target = document(uri);
					const lines = target.getText().split('\n');
					const offset = ({ line, character }) => lines.slice(0, line).reduce((sum, one) => sum + one.length + 1, 0) + character;
					target.set(target.getText().slice(0, offset(range.start)) + text + target.getText().slice(offset(range.end)));
				}
				return true;
			},
		},
		commands: { registerCommand: (id, run) => (commands.set(id, run), { dispose() {} }) },
	};
	const context = { subscriptions: [], workspaceState: { get: key => seen.state.get(key), update: async (key, value) => void seen.state.set(key, value) } };
	return { vscode, context, commands, seen, status, document };
}

test('activate warns, fixes, unstages and remembers without keeping a value', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	const { root } = repo;
	const [first, second] = [f.githubToken(21), f.githubToken(22)];
	write(root, 'a.js', `const token = "${first}";\n`);
	write(root, 'b.js', `const other = "${second}";\n`);
	sh(root, 'add', 'a.js');
	const { vscode, context, commands, seen, status, document } = fake(root);
	const api = activate(context, vscode);
	t.after(() => context.subscriptions.forEach(item => item.dispose()));
	await api.settled();
	const a = path.join(root, 'a.js');
	const b = path.join(root, 'b.js');
	assert.equal(status.text, '$(warning) 1 secret staged');
	assert.equal(status.visible, true);
	assert.deepEqual([...seen.diagnostics.keys()].sort(), [a, b]);
	assert.ok(!JSON.stringify([...seen.diagnostics.values()]).includes(first));

	await commands.get('rscode.secretGuard.show')();
	assert.equal(seen.pick.items.length, 2);
	await seen.pick.button({ item: seen.pick.items[0] });
	assert.equal(sh(root, 'diff', '--cached', '--name-only'), '');
	assert.equal(status.text, '$(warning) 2 secrets in changes');

	const offered = file => seen.actions.provideCodeActions(document({ fsPath: file }), undefined, { diagnostics: seen.diagnostics.get(file) });
	const [move] = offered(a);
	assert.equal(move.title, 'Move to .env and Reference TOKEN');
	await commands.get(move.command.command)(...move.command.arguments);
	assert.equal(fs.readFileSync(a, 'utf8'), 'const token = process.env.TOKEN;\n');
	assert.equal(fs.readFileSync(path.join(root, '.env'), 'utf8'), `TOKEN=${first}\n`);
	await api.settled();

	const allow = offered(b).find(action => action.title === 'Not a Secret');
	await commands.get(allow.command.command)(...allow.command.arguments);
	assert.equal(status.visible, false);
	assert.equal(seen.diagnostics.size, 0);
	const stored = JSON.stringify([...seen.state]) + JSON.stringify(seen.messages) + JSON.stringify(allow);
	assert.ok(!stored.includes(second) && !stored.includes(first));
});

test('commits not pushed are listed without their values', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	const value = f.githubToken(23);
	write(repo.root, 'a.txt', `${value}\n`);
	sh(repo.root, 'add', '-A');
	sh(repo.root, 'commit', '-q', '-m', 'add');
	const { vscode, context, commands, seen } = fake(repo.root);
	activate(context, vscode);
	t.after(() => context.subscriptions.forEach(item => item.dispose()));
	await commands.get('rscode.secretGuard.scanUnpushed')();
	assert.equal(seen.picks.length, 1);
	assert.match(seen.picks[0].detail, /Not found at the tips of remote branches, rotate if it was ever pushed/);
	assert.ok(!JSON.stringify(seen.picks).includes(value));
});

test('a repository that cannot be read is never called clean', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	fs.writeFileSync(path.join(repo.root, '.git', 'index'), 'broken');
	const { vscode, context, commands, seen, status } = fake(repo.root);
	activate(context, vscode);
	t.after(() => context.subscriptions.forEach(item => item.dispose()));
	await commands.get('rscode.secretGuard.show')();
	assert.equal(status.text, '$(warning) Secrets not checked');
	assert.equal(seen.messages.length, 1);
	assert.match(seen.messages[0], /not checked/);
});
