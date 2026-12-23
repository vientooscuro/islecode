'use strict';
// activate against a small fake of the API, over a scratch folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { activate } = require('../extension');

const disposable = { dispose: () => {} };

function fake(root) {
	const state = { commands: new Map(), providers: {}, diagnostics: new Map(), documents: new Map(), clipboard: '', input: undefined, messages: [] };
	const uri = file => ({ scheme: 'file', fsPath: file });
	class Position {
		constructor(line, character) {
			Object.assign(this, { line, character });
		}
	}
	class Range {
		constructor(a, b, c, d) {
			this.start = c === undefined ? a : new Position(a, b);
			this.end = c === undefined ? b : new Position(c, d);
		}
	}
	const document = file => {
		if (!state.documents.has(file)) {
			const doc = {
				uri: uri(file),
				text: fs.readFileSync(file, 'utf8'),
				version: 1,
				isDirty: false,
				getText: () => doc.text,
				lineAt: line => ({ text: doc.text.split('\n')[line] }),
				offsetAt: position => doc.text.split('\n').slice(0, position.line).reduce((sum, line) => sum + line.length + 1, 0) + position.character,
				positionAt: offset => {
					const lines = doc.text.slice(0, offset).split('\n');
					return new Position(lines.length - 1, lines.at(-1).length);
				},
			};
			state.documents.set(file, doc);
		}
		return state.documents.get(file);
	};
	const walk = dir => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
	const register = name => (selector, provider) => ((state.providers[name] = provider), disposable);
	const event = () => disposable;
	const vscode = {
		Position,
		Range,
		Diagnostic: class {
			constructor(range, message, severity) {
				Object.assign(this, { range, message, severity });
			}
		},
		DiagnosticSeverity: { Warning: 1, Hint: 3 },
		DiagnosticTag: { Unnecessary: 1 },
		CodeActionKind: { RefactorExtract: 'refactor.extract' },
		CodeAction: class {
			constructor(title) {
				this.title = title;
			}
		},
		EventEmitter: class {
			event = event;
			fire() {}
			dispose() {}
		},
		RelativePattern: class {
			constructor(folder, pattern) {
				this.pattern = pattern;
			}
		},
		WorkspaceEdit: class {
			edits = [];
			replace(target, range, text) {
				this.edits.push({ target, range, text });
			}
		},
		Uri: { file: uri },
		languages: {
			createDiagnosticCollection: () => ({ clear: () => state.diagnostics.clear(), set: (target, list) => state.diagnostics.set(path.relative(root, target.fsPath), list), dispose: () => {} }),
			registerHoverProvider: register('hover'),
			registerDefinitionProvider: register('definition'),
			registerCompletionItemProvider: register('completion'),
			registerInlayHintsProvider: register('inlay'),
			registerCodeActionsProvider: register('actions'),
		},
		env: { clipboard: { writeText: async text => void (state.clipboard = text), readText: async () => state.clipboard } },
		commands: { registerCommand: (id, run) => (state.commands.set(id, run), disposable), executeCommand: async (...args) => void (state.sent = args) },
		window: {
			showInputBox: async options => state.input ?? options.value,
			showInformationMessage: async (message, options, button) => (state.messages.push(message), button),
			showWarningMessage: async message => void state.messages.push(message),
		},
		workspace: {
			workspaceFolders: [{ uri: uri(root) }],
			textDocuments: [],
			getConfiguration: () => ({ get: () => undefined }),
			findFiles: async () => walk('.').map(file => uri(path.join(root, file))),
			openTextDocument: async target => document(target.fsPath),
			applyEdit: async edit => {
				for (const { target, range, text } of edit.edits) {
					const doc = document(target.fsPath);
					doc.text = doc.text.slice(0, doc.offsetAt(range.start)) + text + doc.text.slice(doc.offsetAt(range.end));
					fs.writeFileSync(target.fsPath, doc.text);
				}
			},
			createFileSystemWatcher: () => ({ onDidChange: event, onDidCreate: event, onDidDelete: event, dispose: () => {} }),
			onDidChangeTextDocument: event,
			onDidChangeConfiguration: event,
			onDidChangeWorkspaceFolders: event,
		},
	};
	return { vscode, state, document };
}

test('problems, extract into code and source locale, copy and paste', async t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'translations-'));
	const context = { subscriptions: [] };
	t.after(() => {
		context.subscriptions.forEach(item => item.dispose());
		fs.rmSync(root, { recursive: true, force: true });
	});
	const put = (file, text) => {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), text);
	};
	const read = file => fs.readFileSync(path.join(root, file), 'utf8');
	put('package.json', '{"dependencies":{"react-i18next":"1"}}');
	put('src/locales/en.json', '{\n  "cart": {\n    "title": "Cart"\n  }\n}\n');
	put('src/locales/de.json', '{\n  "cart": {}\n}\n');
	put('src/Cart.tsx', 'export const Cart = () => <h1>{t(\'cart.title\')}{t(\'cart.nope\')}</h1>;\nexport const Pay = () => <button>Pay now</button>;\n');
	const { vscode, state, document } = fake(root);
	await activate(context, vscode).ready;

	assert.deepStrictEqual(state.diagnostics.get('src/Cart.tsx').map(item => item.message), ['No locale has the key cart.nope.']);
	assert.deepStrictEqual(state.diagnostics.get('src/locales/en.json').map(item => item.message), ['cart.title: missing in de.']);

	const code = document(path.join(root, 'src/Cart.tsx'));
	const position = new vscode.Position(1, code.lineAt(1).text.indexOf('now'));
	const [action] = await state.providers.actions.provideCodeActions(code, new vscode.Range(position, position));
	await state.commands.get(action.command.command)(...action.command.arguments);
	assert.match(read('src/Cart.tsx'), /<button>\{t\('cart\.payNow'\)\}<\/button>/);
	assert.strictEqual(read('src/locales/en.json'), '{\n  "cart": {\n    "title": "Cart",\n    "payNow": "Pay now"\n  }\n}\n');

	await state.commands.get('rscode.translations.sendToAgent')();
	const [id, attached] = state.sent;
	assert.deepStrictEqual([id, attached.label, state.clipboard], ['_isle.agents.attach', 'Missing Translations (2)', '']);
	assert.match(attached.draft, /^Translate what is missing/);
	assert.strictEqual(JSON.parse(attached.text).catalogs['src/locales/{locale}.json'].de['cart.title'].source, 'Cart');

	await state.commands.get('rscode.translations.copyMissing')();
	const copied = JSON.parse(state.clipboard);
	const keys = copied.catalogs['src/locales/{locale}.json'].de;
	assert.strictEqual(keys['cart.title'].context, 'src/Cart.tsx:1');
	keys['cart.title'].translation = 'Korb';
	keys['cart.payNow'].translation = 'Jetzt zahlen';
	state.clipboard = JSON.stringify(copied);
	await state.commands.get('rscode.translations.paste')();
	assert.strictEqual(read('src/locales/de.json'), '{\n  "cart": {\n    "title": "Korb",\n    "payNow": "Jetzt zahlen"\n  }\n}\n');
});

test('a link is neither read, a source nor a target', async t => {
	const { readInside, inside, load } = require('../lib/workspace');
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'translations-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	fs.symlinkSync(__filename, path.join(root, 'en.json'));
	assert.strictEqual(await readInside(root, 'en.json', 1e6, new Map()), undefined);
	assert.strictEqual(await inside(root, 'en.json'), undefined);
	fs.mkdirSync(path.join(root, 'locales'));
	fs.writeFileSync(path.join(root, 'locales/en.json'), '{"a":"A"}');
	fs.symlinkSync(path.join(root, 'locales/en.json'), path.join(root, 'locales/de.json'));
	const project = await load(root, { list: async () => ['locales/en.json', 'locales/de.json'], overlay: () => '{"a":"B"}', cache: new Map() });
	assert.deepStrictEqual([...project.catalogs[0].files.keys()], ['en']);
});
