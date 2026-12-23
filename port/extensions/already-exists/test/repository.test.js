'use strict';
// The check and activate over real scratch repositories, with a small fake of the API.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Index, check } = require('../lib/index');
const { gitIn } = require('../lib/git');
const { activate } = require('../extension');

const PRICE = 'export function formatPrice(cents: number, currency: string): string {\n\tconst whole = (cents / 100).toFixed(2);\n\treturn currency.toUpperCase() + " " + whole.padStart(8);\n}\n';
const COPY = PRICE.replace('formatPrice', 'showAmount').replace(/cents/g, 'value');

function repository(t) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'already-exists-')));
	t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
	const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args]);
	const write = (file, text) => {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), text);
	};
	git('init', '-q', '-b', 'main');
	return { root, git, write };
}

test('only what the change adds is reported, and ignored folders are not read', async t => {
	const { root, git, write } = repository(t);
	write('.gitignore', 'ignored/\n');
	write('src/money.ts', PRICE);
	write('src/old.ts', COPY.replace('showAmount', 'oldAmount'));
	git('add', '-A');
	git('commit', '-qm', 'base');
	git('checkout', '-qb', 'work');
	write('src/cart.ts', COPY);
	git('add', '-A');
	git('commit', '-qm', 'committed on the branch');
	write('src/old.ts', COPY.replace('showAmount', 'oldAmount') + '// touched\n');
	write('src/new.ts', COPY.replace('showAmount', 'untrackedAmount'));
	write('ignored/x.ts', COPY);
	const index = new Index(root);
	const result = await check(index, gitIn(root));
	assert.deepEqual(result.findings.map(f => f.entry.name).sort(), ['showAmount', 'untrackedAmount']);
	assert.equal(index.files.has('ignored/x.ts'), false);
	assert.equal((await check(index, gitIn(root))).parsed, 0);
});

test('a function moved to another file is not a duplicate', async t => {
	const { root, git, write } = repository(t);
	write('src/money.ts', PRICE);
	git('add', '-A');
	git('commit', '-qm', 'base');
	write('src/money.ts', '\n');
	write('src/format.ts', PRICE);
	assert.deepEqual((await check(new Index(root), gitIn(root))).findings, []);
});

test('activate reports on the new declaration and offers its actions', async t => {
	const { root, git, write } = repository(t);
	write('src/money.ts', PRICE);
	git('add', '-A');
	git('commit', '-qm', 'base');
	write('src/cart.ts', COPY);
	const commands = new Map();
	const published = new Map();
	const calls = [];
	let provider;
	let clipboard = '';
	const disposable = { dispose() {} };
	const uri = file => ({ scheme: 'file', fsPath: file });
	class Range {
		constructor(line, column) {
			Object.assign(this, { line, column });
		}
	}
	const vscode = {
		Range,
		Position: Range,
		Location: class {},
		DiagnosticRelatedInformation: class {},
		Diagnostic: class {
			constructor(range, message, severity) {
				Object.assign(this, { range, message, severity });
			}
		},
		CodeAction: class {
			constructor(title) {
				this.title = title;
			}
		},
		CodeActionKind: { QuickFix: 'quickfix' },
		DiagnosticSeverity: { Information: 2, Hint: 3 },
		ProgressLocation: { Window: 10 },
		Uri: { file: uri, from: parts => ({ ...parts, toString: () => parts.path }) },
		languages: {
			createDiagnosticCollection: () => ({
				set: (at, list) => published.set(at.fsPath, list),
				delete: at => published.delete(at.fsPath),
				get: at => published.get(at.fsPath),
				forEach: run => [...published.keys()].forEach(file => run(uri(file))),
				dispose() {},
			}),
			registerCodeActionsProvider: (selector, given) => (provider = given, disposable),
		},
		commands: {
			registerCommand: (id, run) => (commands.set(id, run), disposable),
			executeCommand: async (...args) => calls.push(args),
		},
		window: {
			withProgress: (options, run) => run(),
			showInformationMessage: async () => undefined,
			showWarningMessage: async message => assert.fail(message),
			setStatusBarMessage() {},
		},
		workspace: {
			workspaceFolders: [{ uri: uri(root) }],
			textDocuments: [],
			getConfiguration: () => ({ get: () => undefined }),
			registerTextDocumentContentProvider: () => disposable,
			onDidOpenTextDocument: () => disposable,
			onDidSaveTextDocument: () => disposable,
		},
		env: { clipboard: { writeText: async text => void (clipboard = text) } },
	};
	const state = new Map();
	const context = { subscriptions: [], workspaceState: { get: (key, fallback) => state.get(key) ?? fallback, update: async (key, value) => void state.set(key, value) } };
	activate(context, vscode);
	await commands.get('rscode.alreadyExists.check')();
	const cart = path.join(root, 'src/cart.ts');
	const [diagnostic] = published.get(cart);
	assert.equal(diagnostic.message, 'Similar to formatPrice in src/money.ts (same code)');
	assert.equal(diagnostic.severity, 2);
	const actions = provider.provideCodeActions({ uri: uri(cart) }, diagnostic.range, { diagnostics: [diagnostic] });
	assert.deepEqual(actions.map(a => a.title), ['Open Side by Side', 'Send to Agent', 'Copy Request for an Agent', 'Ignore']);
	const invoke = action => commands.get(action.command.command)(...action.command.arguments);
	await invoke(actions[0]);
	assert.equal(calls.at(-1)[0], 'vscode.diff');
	await invoke(actions[1]);
	const [id, attached] = calls.at(-1);
	assert.deepEqual([id, attached.label, clipboard], ['_isle.agents.attach', 'Similar Code: formatPrice in src/money.ts', '']);
	assert.match(attached.text, /Reuse `formatPrice` \(src\/money\.ts:1\)/);
	assert.match(attached.draft, /^Should this reuse the code that exists\?/);
	await invoke(actions[2]);
	assert.match(clipboard, /Reuse `formatPrice` \(src\/money\.ts:1\)/);
	await invoke(actions[3]);
	assert.equal(published.has(cart), false);
});

test('a repository of 5,000 files is checked in time', { timeout: 60_000 }, async t => {
	const { root, git, write } = repository(t);
	for (let i = 0; i < 5000; i++) {
		write(`src/m${i % 50}/f${i}.ts`, Array.from({ length: 8 }, (_, j) => `export function step${i}x${j}(input: Item[], limit: number) {\n\tconst kept = input.filter(item => item.size${i % 97} > limit);\n\treturn kept.map(item => item.name${j}).join("${i}-${j}");\n}\n`).join('\n'));
	}
	git('add', '-A');
	git('commit', '-qm', 'base');
	write('src/added.ts', Array.from({ length: 30 }, (_, j) => `export function extra${j}(rows: Row[]) {\n\treturn rows.reduce((sum, row) => sum + row.value${j} * row.count, ${j});\n}\n`).join('\n'));
	const index = new Index(root);
	const started = performance.now();
	const result = await check(index, gitIn(root));
	const first = performance.now() - started;
	assert.equal(index.files.size, 5001);
	assert.equal(result.added, 30);
	assert.ok(first < 5000, `${first} ms`);
	t.diagnostic(`first check ${Math.round(first)} ms`);
});
