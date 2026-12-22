'use strict';
// activate against a small fake of the API, over a real repository: the tasks run node for real.
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { repository } = require('./helpers');
const repo = require('../lib/repo');
const { quote, commandLine, markdown } = require('../lib/evidence');
const { activate } = require('../extension');

const files = {
	'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
	"it's a cart.js": 'module.exports = () => 1;\n',
	"it's a cart.test.js": `require('node:test')('t', () => require('node:assert').strictEqual(require("./it's a cart")(), 1));\n`,
	'far.test.js': `require('node:test')('far', () => { throw new Error('not selected'); });\n`,
};

test('a quoted command survives a shell', () => {
	const words = ["it's", 'a b', '$(x)', '"q"', 'plain/path.js'];
	const out = spawnSync('sh', ['-c', `printf '%s\\n' ${words.map(quote).join(' ')}`], { encoding: 'utf8' });
	assert.deepStrictEqual(out.stdout.split('\n').slice(0, -1), words);
	assert.strictEqual(commandLine({ cwd: 'a b', argv: ['go', 'test'] }), "cd 'a b' && go test");
});

test('the fingerprint follows content: an edit changes it, committing the same content does not', async () => {
	const r = repository({ 'a.txt': 'one\n' });
	const base = r.git('rev-parse', 'HEAD').trim();
	const clean = await repo.fingerprint(r.root, base);
	r.write({ 'a.txt': 'two\n' });
	const edited = await repo.fingerprint(r.root, base);
	assert.notStrictEqual(edited, clean);
	r.git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qam', 'two');
	assert.strictEqual(await repo.fingerprint(r.root, base), edited);
	r.write({ '__pycache__/a.pyc': 'x' });
	assert.strictEqual(await repo.fingerprint(r.root, base), edited);
	r.write({ 'new.txt': '' });
	assert.notStrictEqual(await repo.fingerprint(r.root, base), edited);
});

function fake(root, state = new Map()) {
	const seen = { commands: new Map(), asked: [], info: [], clipboard: '', status: {}, ran: [] };
	const disposable = { dispose() {} };
	const listeners = { process: new Set(), end: new Set() };
	const on = set => listener => (set.add(listener), { dispose: () => set.delete(listener) });
	class ProcessExecution {
		constructor(process, args, options) {
			Object.assign(this, { process, args, options });
		}
	}
	const vscode = {
		ProcessExecution,
		Task: class {
			constructor(definition, scope, name, source, execution, matchers) {
				Object.assign(this, { definition, name, execution, matchers });
			}
		},
		TaskRevealKind: { Always: 1 },
		TaskPanelKind: { Shared: 1 },
		ProgressLocation: { Window: 10 },
		StatusBarAlignment: { Left: 1 },
		ThemeColor: class {},
		MarkdownString: class {
			appendText() {}
			appendMarkdown() {}
		},
		RelativePattern: class {},
		tasks: {
			onDidEndTaskProcess: on(listeners.process),
			onDidEndTask: on(listeners.end),
			executeTask: async task => {
				const { process: program, args, options } = task.execution;
				const env = { ...process.env, ...options.env };
				delete env.NODE_TEST_CONTEXT;
				const result = spawnSync(program, args, { cwd: options.cwd, env, encoding: 'utf8' });
				seen.ran.push({ program, args, status: result.status, out: result.stdout });
				const execution = { task, terminate() {} };
				setImmediate(() => listeners.process.forEach(listener => listener({ execution, exitCode: result.status })));
				return execution;
			},
		},
		window: {
			terminals: [],
			createStatusBarItem: () => Object.assign(seen.status, { show() {}, hide() {} }),
			onDidOpenTerminal: () => disposable,
			showInformationMessage: async text => void seen.info.push(text),
			showErrorMessage: async text => void seen.info.push(text),
			showWarningMessage: async (text, options, button) => (seen.asked.push(options.detail), seen.answer ?? button),
			showQuickPick: async () => undefined,
			setStatusBarMessage() {},
			withProgress: (options, run) => run({}, { isCancellationRequested: false, onCancellationRequested: () => disposable }),
		},
		workspace: {
			isTrusted: true,
			workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }],
			saveAll: async () => true,
			onDidSaveTextDocument: () => disposable,
			createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, onDidDelete() {}, dispose() {} }),
		},
		commands: { registerCommand: (id, run) => (seen.commands.set(id, run), disposable) },
		env: { clipboard: { writeText: async text => void (seen.clipboard = text) } },
	};
	const context = { subscriptions: [], workspaceState: { get: (key, fallback) => state.get(key) ?? fallback, update: async (key, value) => void state.set(key, value) } };
	return { vscode, context, seen, state };
}

test('asks once, runs only the affected test with node, binds the result to the content', async () => {
	const r = repository(files);
	r.write({ "it's a cart.js": 'module.exports = () => 1; // edited\n' });
	const { vscode, context, seen, state } = fake(r.root);
	activate(context, vscode);
	const run = () => seen.commands.get('rscode.affectedTests.run')();

	seen.answer = 'Cancel';
	await run();
	assert.strictEqual(seen.ran.length, 0);

	seen.answer = undefined;
	await run();
	assert.deepStrictEqual(seen.info, []);
	assert.deepStrictEqual(seen.ran.map(step => [step.program, step.args, step.status]), [['node', ['--test', "./it's a cart.test.js"], 0]]);
	assert.match(seen.status.text, /passed/);
	assert.match(seen.asked[1], /node --test '\.\/it'\\''s a cart\.test\.js'/);

	await seen.commands.get('rscode.affectedTests.copyEvidence')();
	assert.match(seen.clipboard, /Result: passed\n/);
	assert.match(seen.clipboard, /working tree fingerprint [0-9a-f]{12}/);
	assert.match(seen.clipboard, /does not see dynamic imports/);

	r.write({ "it's a cart.js": 'module.exports = () => 2;\n' });
	await seen.commands.get('rscode.affectedTests.copyEvidence')();
	assert.match(seen.clipboard, /passed \(outdated/);
	assert.match(seen.status.text, /outdated/);

	await run();
	assert.strictEqual(seen.asked.length, 2);
	assert.match(seen.status.text, /failed/);

	// A new window of the same worktree shows the kept result.
	const again = fake(r.root, state);
	await activate(again.context, again.vscode);
	assert.match(again.seen.status.text, /failed/);
});

test('nothing runs in an untrusted workspace', async () => {
	const { vscode, context, seen } = fake(repository(files).root);
	vscode.workspace.isTrusted = false;
	activate(context, vscode);
	await seen.commands.get('rscode.affectedTests.run')();
	assert.match(seen.info[0], /trusted/);
	assert.strictEqual(seen.ran.length, 0);
});

test('evidence escapes what a file name brings', () => {
	const text = markdown({ passed: false, head: 'a'.repeat(40), fingerprint: 'b'.repeat(64), label: 'l', changed: 1, at: 0, ms: 61_000, steps: [{ tool: 'go', command: 'go test ```', reasons: ['`x` @someone'], exit: 1 }], uncovered: ['a\n## b'] });
	assert.match(text, /````sh/);
	assert.match(text, /\\`x\\` \\@someone/);
	assert.match(text, /- a \\#\\# b/);
});
