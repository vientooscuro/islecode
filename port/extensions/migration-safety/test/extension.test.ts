import { afterAll, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'migsafety-ext-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const file = join(root, 'supabase/migrations/2_b.sql');
const text = 'DROP TABLE users;\n';
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, text);
// A neighbour that sets lock_timeout, so its absence here is reported.
writeFileSync(join(dirname(file), '1_a.sql'), "SET lock_timeout = '2s';\n");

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

mock.module('vscode', () => fake);
const { activate } = require('../extension');

test('activate publishes diagnostics, explains them and offers fixes', async () => {
	const context = { subscriptions: [] as { dispose(): void }[] };
	activate(context);
	const diagnostics = await published.promise;
	expect(diagnostics.map((d: any) => [d.code, d.severity]).sort()).toEqual([['drop', 1], ['lock-timeout', 2]]);
	const manifest = require('../package.json');
	expect(registered.sort()).toEqual(manifest.contributes.commands.map((c: any) => c.command).sort());
	const hover = providers.hover.provideHover(document, new Position(0, 0));
	expect(hover.contents.map((c: any) => c.value).join()).toMatch(/Data Dropped[\s\S]*Safe way/);
	const titles = providers.actions.provideCodeActions(document, new Range(new Position(0, 0), new Position(0, 1))).map((a: any) => a.title);
	expect(titles).toContain('Allow drop Here…');
	expect(titles).toContain('Check the Size of users');
	expect(titles).toContain('Set lock_timeout Before This Statement');
	context.subscriptions.forEach(s => s.dispose());
});
