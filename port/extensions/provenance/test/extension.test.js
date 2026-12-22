'use strict';
// activate against a small fake of the API, real git and a synthetic log.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { fixture, claude } = require('./logs');

test('the command opens a card at the line and its actions copy', async t => {
	const f = fixture();
	t.after(f.remove);
	const text = 'const total = items.reduce(add, 0);\nconst tax = total * TAX_RATE;\n';
	const file = f.write('price.js', text);
	const log = claude(1, f.repo);
	f.jsonl(f.claudeFile(1), [log.ask(1, 'Add [tax](command:x)'), ...log.use(2, 'Write', { file_path: file, content: text })]);
	process.env.CLAUDE_CONFIG_DIR = path.dirname(f.homes.claude);
	process.env.CODEX_HOME = f.homes.codex;

	const commands = new Map();
	const threads = [];
	const decorations = [];
	let clipboard = '';
	const none = { dispose() {} };
	class Range {
		constructor(startLine, startCharacter, endLine) {
			Object.assign(this, { startLine, endLine });
		}
	}
	const document = { uri: { scheme: 'file', fsPath: file }, version: 1, lineCount: 3, getText: () => text, lineAt: line => ({ text: text.split('\n')[line] }) };
	const editor = { document, selection: { start: { line: 1 }, end: { line: 1, character: 3 } }, setDecorations: (type, ranges) => decorations.push([type.id, ranges.length]) };
	const vscode = {
		Range,
		MarkdownString: class {
			constructor(value) {
				this.value = value;
			}
		},
		ThemeColor: class {
			constructor(id) {
				this.id = id;
			}
		},
		CommentMode: { Preview: 1 },
		CommentThreadCollapsibleState: { Expanded: 1 },
		ProgressLocation: { Notification: 15 },
		OverviewRulerLane: { Left: 1 },
		CancellationTokenSource: class {
			token = { isCancellationRequested: false };
			cancel() {
				this.token.isCancellationRequested = true;
			}
		},
		comments: { createCommentController: () => ({ createCommentThread: (uri, range, comments) => (threads.push({ range, comments, dispose() {} }), threads.at(-1)), dispose() {} }) },
		commands: { registerCommand: (id, run) => (commands.set(id, run), none), executeCommand: async () => {} },
		env: { clipboard: { writeText: async value => (clipboard = value) } },
		window: {
			activeTextEditor: editor,
			createTextEditorDecorationType: options => ({ id: options.backgroundColor.id, dispose() {} }),
			onDidChangeActiveTextEditor: () => none,
			setStatusBarMessage: () => none,
			showInformationMessage: async () => {},
			showErrorMessage: async message => assert.fail(message),
		},
		workspace: { onDidSaveTextDocument: () => none, registerTextDocumentContentProvider: () => none },
	};
	const load = Module._load;
	Module._load = (request, ...rest) => (request === 'vscode' ? vscode : load(request, ...rest));
	t.after(() => (Module._load = load));
	const context = { subscriptions: [] };
	require('../extension').activate(context);
	t.after(() => context.subscriptions.forEach(entry => entry.dispose()));

	const manifest = require('../package.json');
	assert.deepStrictEqual([...commands.keys()].sort(), manifest.contributes.commands.map(entry => entry.command).sort());

	await commands.get('rscode.provenance.why')();
	const [thread] = threads;
	const [comment] = thread.comments;
	assert.deepStrictEqual([thread.range.startLine, comment.author.name, comment.label, thread.canReply, thread.contextValue], [1, 'Claude Code', 'Exact match', false, 'found']);
	assert.ok(comment.body.value.includes('price\\.js') && !comment.body.value.includes('](command'));
	assert.strictEqual(comment.body.isTrusted, undefined);
	await commands.get('rscode.provenance.copyRequest')();
	assert.strictEqual(clipboard, 'Add [tax](command:x)');
	await commands.get('rscode.provenance.copyResume')();
	assert.match(clipboard, /^claude --resume 0{8}-/);

	await commands.get('rscode.provenance.showAgentLines')();
	assert.deepStrictEqual(decorations, [['rscode.provenance.claudeBackground', 2], ['rscode.provenance.codexBackground', 0]]);
});
