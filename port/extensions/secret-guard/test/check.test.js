'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sh, write, commit, repository } = require('./repo');
const { activate } = require('../extension');
const manifest = require('../package.json');
const f = require('./fake');

const CHECK = '_isle.secrets.check';
const line = (name, value) => `const ${name} = "${value}";\n`;

/** The command of an activated extension, and what the person marked as no secret. */
function guard(t, { enabled = true } = {}) {
	const commands = new Map();
	const stub = () => ({ dispose() {} });
	const status = { show() {}, hide() {}, dispose() {} };
	const vscode = {
		StatusBarAlignment: { Left: 1 },
		CodeActionKind: { QuickFix: 'quickfix' },
		Uri: { file: fsPath => ({ fsPath, scheme: 'file' }) },
		languages: { createDiagnosticCollection: () => ({ clear() {}, set() {}, dispose() {} }), registerCodeActionsProvider: stub },
		window: { createStatusBarItem: () => status, onDidChangeWindowState: stub },
		workspace: {
			getConfiguration: () => ({ inspect: () => undefined, get: () => enabled }),
			createFileSystemWatcher: () => ({ onDidChange: stub, onDidCreate: stub, onDidDelete: stub, dispose() {} }),
			onDidSaveTextDocument: stub, onDidChangeWorkspaceFolders: stub, onDidChangeConfiguration: stub,
		},
		commands: { registerCommand: (id, run) => (commands.set(id, run), { dispose() {} }) },
	};
	const context = { subscriptions: [], workspaceState: { get: () => undefined, update: async () => {} } };
	activate(context, vscode);
	t.after(() => context.subscriptions.forEach(item => item.dispose()));
	return commands.get(CHECK);
}

function fixture(t) {
	const repo = repository();
	t.after(repo.remove);
	const { root } = repo;
	commit(root, 'a.js', 'one\ntwo\n');
	const head = () => sh(root, 'rev-parse', 'HEAD').trim();
	const tree = () => (sh(root, 'add', '-A'), sh(root, 'write-tree').trim());
	return { root, head, tree };
}

test('the command activates the extension', () => assert.ok(manifest.activationEvents.includes(`onCommand:${CHECK}`)));

test('a commit is judged by its tree, not by the working tree', { timeout: 60_000 }, async t => {
	const { root, head, tree } = fixture(t);
	const check = guard(t);
	const value = f.githubToken(31);
	write(root, 'a.js', `one\ntwo\n${line('token', value)}`);
	const dirty = tree();
	write(root, 'a.js', 'one\ntwo\n');
	const answer = await check({ kind: 'commit', root, tree: dirty, range: { bases: [head()] } });
	assert.deepEqual(answer, { findings: [{ severity: 'block', message: 'GitHub token', path: 'a.js', line: 3 }] });
	const clean = tree();
	write(root, 'a.js', line('token', value));
	assert.deepEqual(await check({ kind: 'commit', root, tree: clean, range: { bases: [head()] } }), { findings: [] });
	assert.ok(!JSON.stringify(answer).includes(value));
});

test('a token with a wrong checksum only warns', { timeout: 60_000 }, async t => {
	const { root, head, tree } = fixture(t);
	const value = f.githubToken(32);
	write(root, 'b.js', line('one', value.slice(0, -1) + (value.endsWith('a') ? 'b' : 'a')) + line('two', f.githubToken(33)));
	const { findings } = await guard(t)({ kind: 'commit', root, tree: tree(), range: { bases: [head()] } });
	assert.deepEqual(findings.map(one => [one.severity, one.line]), [['block', 2], ['warn', 1]]);
});

test('a merge answers only for lines that no parent has', { timeout: 60_000 }, async t => {
	const { root, head, tree } = fixture(t);
	sh(root, 'checkout', '-q', '-b', 'side');
	commit(root, 'side.js', line('theirs', f.githubToken(34)));
	const side = head();
	sh(root, 'checkout', '-q', 'main');
	commit(root, 'main.js', 'mine\n');
	const main = head();
	sh(root, 'merge', '-q', '--no-commit', 'side');
	const check = guard(t);
	const merged = { kind: 'commit', root, tree: tree(), range: { bases: [main, side] } };
	assert.deepEqual(await check(merged), { findings: [] });
	write(root, 'main.js', line('ours', f.githubToken(35)));
	assert.deepEqual((await check({ ...merged, tree: tree() })).findings.map(one => one.path), ['main.js']);
});

test('a push is judged by its commits, also when a later one takes the value out', { timeout: 60_000 }, async t => {
	const { root, head } = fixture(t);
	const value = f.githubToken(36);
	commit(root, 'é "x".js', line('token', value));
	const first = head();
	commit(root, 'é "x".js', 'gone\n');
	const second = head();
	const check = guard(t);
	const push = commits => check({ kind: 'push', root, range: { commits } });
	const answer = await push([second, first]);
	assert.deepEqual(answer.findings, [{ severity: 'block', message: 'GitHub token', path: 'é "x".js', line: 1, commit: first }]);
	assert.ok(!JSON.stringify(answer).includes(value));
	assert.deepEqual(await push([second]), { findings: [] });
	const start = sh(root, 'rev-list', '--max-parents=0', 'HEAD').trim();
	assert.deepEqual(await push([start]), { findings: [] });
});

test('a first commit counts whole', { timeout: 60_000 }, async t => {
	const repo = repository();
	t.after(repo.remove);
	commit(repo.root, 'a.js', line('token', f.githubToken(37)));
	const id = sh(repo.root, 'rev-parse', 'HEAD').trim();
	assert.equal((await guard(t)({ kind: 'push', root: repo.root, range: { commits: [id] } })).findings.length, 1);
});

test('what cannot be read is an error and never a clean answer', { timeout: 60_000 }, async t => {
	const { root, head } = fixture(t);
	const check = guard(t);
	const missing = '1'.repeat(40);
	const refused = [
		undefined,
		{ kind: 'commit', root, tree: missing, range: { bases: [head()] } },
		{ kind: 'commit', root, tree: '--output=x', range: { bases: [head()] } },
		{ kind: 'commit', root, tree: head(), range: {} },
		{ kind: 'push', root, range: { commits: ['--all'] } },
		{ kind: 'push', root, range: { commits: [missing] } },
		{ kind: 'push', root: 'relative', range: { commits: [head()] } },
		{ kind: 'other', root },
	];
	for (const request of refused) {
		await assert.rejects(check(request), undefined, JSON.stringify(request));
	}
	assert.ok(!fs.existsSync(path.join(root, 'x')));
	const token = { onCancellationRequested: run => (run(), { dispose() {} }) };
	await assert.rejects(check({ kind: 'push', root, range: { commits: [head()] } }, token));
});

test('a folder where Secret Guard is off says so', async t => {
	assert.deepEqual(await guard(t, { enabled: false })({ kind: 'commit', root: path.resolve('/x') }), { findings: [], off: true });
});
