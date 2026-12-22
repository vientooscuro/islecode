'use strict';
// activate against a small fake of the API, over a real scratch repository.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { activate } = require('../extension');

const make = required => `openapi: 3.0.0
paths:
  /payments:
    post:
      operationId: pay
      requestBody:
        content:
          application/json:
            schema:
              $ref: './schemas.yaml#/Pay'
      responses:
        '200': {description: ok}
`;
const schemas = required => `Pay:\n  type: object\n  required: [${required}]\n  properties:\n    currency: {type: string}\n`;

function fake(root) {
	const commands = new Map();
	const watched = [];
	const providers = {};
	const diagnostics = new Map();
	const documents = [];
	const disposable = { dispose() {} };
	const event = () => () => disposable;
	const uri = file => ({ scheme: 'file', fsPath: file, path: file });
	const document = (file, languageId) => {
		const content = fs.readFileSync(file, 'utf8');
		return { uri: uri(file), languageId, version: 1, getText: () => content, lineAt: line => ({ text: content.split('\n')[line] }) };
	};
	class Range {
		constructor(line, column, endLine, endColumn) {
			Object.assign(this, { start: { line, character: column }, end: { line: endLine, character: endColumn } });
		}
	}
	const register = name => (selector, provider) => (providers[name] = provider, disposable);
	const vscode = {
		Range,
		Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
		Location: class { constructor(target, position) { Object.assign(this, { uri: target, position }); } },
		Diagnostic: class { constructor(range, message, severity) { Object.assign(this, { range, message, severity }); } },
		DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
		CodeLens: class { constructor(range, command) { Object.assign(this, { range, command }); } },
		EventEmitter: class { event = event(); fire() {} },
		Uri: { file: uri, from: fields => ({ ...fields, fsPath: fields.path }) },
		languages: {
			createDiagnosticCollection: () => ({ clear: () => diagnostics.clear(), set: (target, list) => diagnostics.set(target.fsPath, list), dispose() {} }),
			registerCodeLensProvider: register('lens'),
			registerDocumentSymbolProvider: register('symbols'),
			registerDefinitionProvider: register('definition'),
			registerHoverProvider: register('hover'),
		},
		commands: { registerCommand: (id, run) => (commands.set(id, run), disposable) },
		window: {
			shown: [],
			async showTextDocument(target) { this.shown.push(target); },
			showInformationMessage() {},
		},
		workspace: {
			isTrusted: true,
			workspaceFolders: [{ uri: uri(root) }],
			createFileSystemWatcher: () => ({ onDidChange: run => (watched.push(run), disposable), onDidCreate: () => disposable, onDidDelete: () => disposable, dispose() {} }),
			textDocuments: documents,
			getWorkspaceFolder: () => ({ uri: uri(root) }),
			getConfiguration: () => ({ get: (key, fallback) => fallback }),
			findFiles: async pattern => fs.readdirSync(root).filter(name => (pattern.includes('yaml') ? /\.yaml$/ : pattern.includes('js,') ? /\.ts$/ : /\.http$/).test(name)).map(name => uri(path.join(root, name))),
			asRelativePath: target => path.relative(root, target.fsPath),
			openTextDocument: async target => target.content !== undefined ? { languageId: target.language, getText: () => target.content } : target.scheme === 'islecode-api-contract' ? { getText: () => providers.report.provideTextDocumentContent(target) } : document(target.fsPath, 'yaml'),
			registerTextDocumentContentProvider: (scheme, provider) => (providers.report = provider, disposable),
			onDidOpenTextDocument: event(), onDidChangeTextDocument: event(), onDidSaveTextDocument: event(), onDidCloseTextDocument: event(), onDidGrantWorkspaceTrust: event(),
		},
	};
	return { vscode, commands, providers, diagnostics, documents, document, watched };
}

test('warns at the line of a referenced file, compares, and writes a request once', async t => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'api-contract-')));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' });
	const write = (name, content) => fs.writeFileSync(path.join(root, name), content);
	git('init', '-q', '-b', 'main');
	write('openapi.yaml', make());
	write('schemas.yaml', schemas(''));
	write('client.ts', "fetch('/payments', { method: 'POST' });\n");
	git('add', '.');
	git('commit', '-qm', 'base');
	git('checkout', '-qb', 'work');
	write('schemas.yaml', schemas('currency'));
	git('commit', '-qam', 'require');

	const app = fake(root);
	const spec = app.document(path.join(root, 'openapi.yaml'), 'yaml');
	app.documents.push(spec);
	activate({ subscriptions: [] }, app.vscode);

	await app.providers.lens.provideCodeLenses(spec);
	// The uses are searched after the first answer.
	let titles = [];
	for (let i = 0; i < 100 && titles.length < 3; i++) {
		await new Promise(resolve => setTimeout(resolve, 20));
		titles = (await app.providers.lens.provideCodeLenses(spec)).map(lens => lens.command.title);
	}
	assert.deepStrictEqual(titles, ['$(warning) 1 breaking · Compare API with Base', '$(play) Send Request', 'Used in 1 file']);
	const [warning] = app.diagnostics.get(path.join(root, 'schemas.yaml'));
	assert.strictEqual(warning.message, 'Clients that send no "currency" now fail. Breaking request change in POST /payments.');
	assert.deepStrictEqual([warning.range.start.line, warning.severity], [2, 1]);

	const target = await app.providers.definition.provideDefinition(spec, { line: 9, character: 25 });
	assert.deepStrictEqual([path.basename(target.uri.fsPath), target.position.line], ['schemas.yaml', 0]);

	await app.commands.get('rscode.apiContract.compare')(spec.uri);
	assert.match(app.vscode.window.shown.at(-1).getText(), /merge base with main[^]*## Breaking/);

	const send = () => app.commands.get('rscode.apiContract.sendRequest')(spec.uri, '/payments', 'post');
	await send();
	const request = app.vscode.window.shown.at(-1);
	assert.match(request.getText(), /# @name pay\nPOST \{\{baseUrl\}\}\/payments/);
	app.documents.push(request);
	await send();
	assert.strictEqual(app.vscode.window.shown.at(-1), request);
});

test('a closed description that an agent changes is found, listed and briefed without being opened', async t => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'api-contract-')));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' });
	const write = (name, content) => fs.writeFileSync(path.join(root, name), content);
	git('init', '-q', '-b', 'main');
	write('openapi.yaml', make());
	write('schemas.yaml', schemas(''));
	git('add', '.');
	git('commit', '-qm', 'base');

	const app = fake(root);
	app.vscode.workspace.openTextDocument = async target => ({ getText: () => app.providers.report.provideTextDocumentContent(target) });
	const api = activate({ subscriptions: [] }, app.vscode);
	assert.deepStrictEqual(await api.brief(root), { files: [] });

	write('schemas.yaml', schemas('currency'));
	const found = await api.brief(root);
	assert.deepStrictEqual(found.files.map(file => [file.path, file.findings.map(finding => [finding.line, finding.title, finding.message])]), [
		['schemas.yaml', [[3, 'Breaking request change in POST /payments', 'Clients that send no "currency" now fail.']]],
	]);
	assert.strictEqual(app.diagnostics.size, 0);

	await app.commands.get('rscode.apiContract.compare')();
	assert.strictEqual(app.diagnostics.get(path.join(root, 'schemas.yaml')).length, 1);
	assert.match(app.vscode.window.shown.at(-1).getText(), /## Breaking/);

	// The watcher alone, for a description that was never opened.
	const changedOnDisk = async content => {
		write('openapi.yaml', content);
		app.watched.forEach(run => run(app.vscode.Uri.file(path.join(root, 'openapi.yaml'))));
		await new Promise(resolve => setTimeout(resolve, 1500));
	};
	git('checkout', '-q', 'schemas.yaml');
	await changedOnDisk(make());
	assert.strictEqual(app.diagnostics.size, 0);
	await changedOnDisk(make().replace('/payments:', '/pays:'));
	assert.match(app.diagnostics.get(path.join(root, 'openapi.yaml'))[0].message, /is removed/);
});
