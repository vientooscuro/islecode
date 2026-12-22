'use strict';
// activate against a small fake of the API: a send from a code lens to the response document.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'http-client-ext-')));
const commands = new Map();
const providers = {};
const opened = [];
const problems = new Map();
let trusted = true;
const warnings = [];

class Disposable {
	dispose() {}
}
const event = () => new Disposable();
class Emitter {
	constructor() {
		this.event = event;
	}
	fire() {}
	dispose() {}
}
const uri = fields => ({ ...fields, toString: () => `${fields.scheme}:${fields.path}?${fields.query ?? ''}`, fsPath: fields.path });

const text = () => fs.readFileSync(path.join(root, 'api.http'), 'utf8');
const document = {
	uri: uri({ scheme: 'file', path: path.join(root, 'api.http') }),
	languageId: 'http',
	version: 1,
	getText: text,
	lineAt: line => ({ text: text().split('\n')[line] }),
};

const register = name => (selector, provider) => {
	providers[`${name}:${selector.language}`] = provider;
	return new Disposable();
};
const vscode = {
	EventEmitter: Emitter,
	Range: class {
		constructor(a, b, c, d) {
			Object.assign(this, { a, b, c, d });
		}
	},
	CodeLens: class {
		constructor(range, command) {
			Object.assign(this, { range, command });
		}
	},
	Diagnostic: class {
		constructor(range, message, severity) {
			Object.assign(this, { range, message, severity });
		}
	},
	DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
	FoldingRange: class {
		constructor(start, end, kind) {
			Object.assign(this, { start, end, kind });
		}
	},
	FoldingRangeKind: { Imports: 2 },
	ViewColumn: { Beside: -2, Active: -1 },
	Uri: { from: uri },
	MarkdownString: class {
		value = '';
		appendText(value) {
			this.value += value;
		}
		appendMarkdown(value) {
			this.value += value;
		}
	},
	Hover: class {
		constructor(markdown) {
			this.markdown = markdown;
		}
	},
	commands: {
		registerCommand: (id, run) => (commands.set(id, run), new Disposable()),
		executeCommand: async () => {},
	},
	languages: {
		createDiagnosticCollection: () => ({ set: (at, list) => problems.set(at.path, list), delete() {}, dispose() {} }),
		registerCodeLensProvider: register('lens'),
		registerFoldingRangeProvider: register('folding'),
		registerDocumentSymbolProvider: register('symbols'),
		registerCompletionItemProvider: register('completion'),
		registerHoverProvider: register('hover'),
	},
	window: {
		activeTextEditor: undefined,
		showTextDocument: async shown => opened.push(shown),
		showWarningMessage: async message => void warnings.push(message),
		showInformationMessage: async () => {},
		showErrorMessage: async () => {},
		setStatusBarMessage: () => {},
	},
	env: { clipboard: { writeText: async value => (vscode.copied = value) } },
	workspace: {
		get isTrusted() {
			return trusted;
		},
		workspaceFolders: [{ uri: uri({ scheme: 'file', path: root }) }],
		textDocuments: [],
		getConfiguration: () => ({ get: () => undefined }),
		openTextDocument: async at => (at.scheme === 'file' ? document : { uri: at, getText: () => providers.content.provideTextDocumentContent(at) }),
		registerTextDocumentContentProvider: (scheme, provider) => ((providers.content = provider), new Disposable()),
		createFileSystemWatcher: () => ({ onDidCreate: event, onDidChange: event, onDidDelete: event, dispose() {} }),
		onDidOpenTextDocument: event,
		onDidChangeTextDocument: event,
		onDidSaveTextDocument: event,
		onDidCloseTextDocument: event,
		onDidGrantWorkspaceTrust: event,
	},
};
const load = Module._load;
// Set up just before the require: `bun test` runs every extension's tests in one process, each with its own fake.
function fakeApi() {
	if (process.versions.bun) {
		require('bun:test').mock.module('vscode', () => vscode);
	} else {
		Module._load = function (request, ...rest) {
			return request === 'vscode' ? vscode : load.call(this, request, ...rest);
		};
	}
}

const context = { subscriptions: [], workspaceState: { get: () => undefined, update: async () => {} } };
let server;
test.before(async () => {
	server = http.createServer((request, response) => {
		response.writeHead(200, { 'content-type': 'application/json' });
		response.end(JSON.stringify({ token: 't-1', got: request.headers.authorization ?? null }));
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	fs.writeFileSync(path.join(root, 'http-client.env.json'), JSON.stringify({ dev: { host: `127.0.0.1:${server.address().port}` }, prod: { host: 'x.test' } }));
	fs.writeFileSync(path.join(root, 'api.http'), '# @name login\nPOST http://{{host}}/login\n\n###\nGET http://{{host}}/me\nAuthorization: Bearer {{login.response.body.$.token}}\n');
});
test.after(() => {
	context.subscriptions.forEach(item => item.dispose());
	Module._load = load;
	server.close();
	fs.rmSync(root, { recursive: true, force: true });
});

test('send, reference the response, compare and copy', async () => {
	fakeApi();
	require('../extension').activate(context);
	const lenses = () => providers['lens:http'].provideCodeLenses(document).map(item => item.command.title);
	assert.deepEqual(lenses(), ['$(play) Send Request', 'Copy as cURL', 'dev', '$(play) Send Request', 'Copy as cURL', 'dev']);

	await commands.get('rscode.http.send')(document.uri, 1);
	await commands.get('rscode.http.send')(document.uri, 4);
	const second = opened.at(-1).getText();
	assert.match(second, /^HTTP\/1\.1 200 OK\n/);
	assert.match(second, /"got": "Bearer t-1"/);
	const folding = providers['folding:http-response'].provideFoldingRanges({ getText: () => second });
	assert.equal(folding[0].kind, vscode.FoldingRangeKind.Imports);

	await commands.get('rscode.http.send')(document.uri, 4);
	const titles = providers['lens:http-response'].provideCodeLenses(opened.at(-1)).map(item => item.command.title);
	assert.deepEqual(titles, ['Compare With Previous Response', 'Save Body to File', 'Copy Body']);

	await commands.get('rscode.http.copyCurl')(document.uri, 4);
	assert.match(vscode.copied, /Authorization: Bearer t-1/);

	const hover = () => providers['hover:http'].provideHover(document, { line: 5, character: 30 });
	assert.match(hover().markdown.value, /^••••••[\s\S]*Secret/);
});

test('an untrusted workspace sends nothing', async () => {
	trusted = false;
	const before = opened.length;
	await commands.get('rscode.http.send')(document.uri, 1);
	await commands.get('rscode.http.copyCurl')(document.uri, 1);
	assert.equal(opened.length, before);
	assert.match(warnings.at(-1), /untrusted/);
	trusted = true;
});
