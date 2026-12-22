'use strict';
// A scratch repository with a branch that adds dependencies: the scan, then activate against a small fake of the API.
const assert = require('node:assert');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { scanRepository } = require('../lib/repository');

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dg-repo-')));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const git = (...args) => childProcess.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: scratch, stdio: 'pipe' });
const write = (file, value) => {
	fs.mkdirSync(path.dirname(path.join(scratch, file)), { recursive: true });
	fs.writeFileSync(path.join(scratch, file), typeof value === 'string' ? value : JSON.stringify(value, null, '\t'));
};
const lock = names => ({ lockfileVersion: 3, packages: Object.fromEntries(names.map(name => [`node_modules/${name}`, { version: '1.0.0' }])) });

git('init', '-q', '-b', 'main');
write('web/package.json', { dependencies: { express: '1.0.0' } });
write('web/package-lock.json', lock(['express']));
write('core/Cargo.toml', '[workspace]\nmembers = ["a"]\n\n[workspace.dependencies]\nserde = "1.0.0"\n');
write('core/a/Cargo.toml', '[package]\nname = "a"\n\n[dependencies]\n');
git('add', '-A');
git('commit', '-qm', 'base');
git('checkout', '-qb', 'work');
write('web/package.json', { dependencies: { express: '1.0.0', expres: '1.0.0' } });
write('web/package-lock.json', lock(['express', 'expres', 'ms']));
git('commit', '-qam', 'add');
write('core/a/Cargo.toml', '[package]\nname = "a"\n\n[dependencies]\nserde.workspace = true\n');
write('api/requirements.txt', 'requests==2.0.0\n');
write('node_modules/x/package.json', { dependencies: { ignored: '1' } });

test('the branch and the working tree are compared with the merge base', async () => {
	const out = await scanRepository(path.join(scratch, 'web'));
	assert.strictEqual(out.ref, 'main');
	const added = out.added.map(item => [item.name, item.file, item.uncommitted, item.spec]).sort();
	assert.deepStrictEqual(added, [
		['expres', 'web/package.json', false, '1.0.0'],
		['requests', 'api/requirements.txt', true, '==2.0.0'],
		['serde', 'core/a/Cargo.toml', true, '1.0.0'],
	]);
	assert.deepStrictEqual(out.transitive.map(item => item.name), ['ms']);
});

test('activate shows the view, squiggles the typo and ignores a finding', async () => {
	const commands = new Map();
	const context = new Map();
	const diagnostics = new Map();
	const stored = new Map();
	const asked = [];
	let reply;
	const checked = [];
	let tree;
	let copied;
	let hover;
	const none = { dispose() {} };
	class EventEmitter {
		event = () => none;
		fire() {}
	}
	const range = (a, b, c, d) => ({ start: { line: a, character: b }, end: { line: c, character: d } });
	const fake = {
		EventEmitter,
		TreeItem: class {
			constructor(label, collapsibleState) {
				Object.assign(this, { label, collapsibleState });
			}
		},
		TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
		ThemeIcon: class {
			constructor(id) {
				this.id = id;
			}
		},
		ThemeColor: class {},
		MarkdownString: class {
			constructor(value) {
				this.value = value;
			}
		},
		Hover: class {
			constructor(contents) {
				this.contents = contents;
			}
		},
		Range: class {
			constructor(a, b, c, d) {
				Object.assign(this, typeof a === 'number' ? range(a, b, c, d) : { start: a, end: b });
			}
		},
		Diagnostic: class {
			constructor(at, message, severity) {
				Object.assign(this, { range: at, message, severity });
			}
		},
		DiagnosticSeverity: { Warning: 1 },
		ProgressLocation: { Notification: 15 },
		Uri: { file: fsPath => ({ scheme: 'file', fsPath }), parse: value => value },
		env: { clipboard: { writeText: async value => (copied = value) }, openExternal: async () => true },
		languages: {
			createDiagnosticCollection: () => ({ clear: () => diagnostics.clear(), set: (uri, list) => diagnostics.set(uri.fsPath, list), dispose() {} }),
			registerHoverProvider: (_selector, provider) => ((hover = provider), none),
		},
		extensions: { getExtension: () => undefined },
		commands: {
			registerCommand: (id, handler) => (commands.set(id, handler), none),
			executeCommand: async (id, key, value) => id === 'setContext' && context.set(key, value),
		},
		window: {
			createTreeView: (_id, options) => (tree = { provider: options.treeDataProvider, dispose() {} }),
			showInformationMessage: async (message, options) => (asked.push([message, options?.detail]), reply),
			setStatusBarMessage: () => {},
			withProgress: (_options, run) => run(),
		},
		workspace: {
			workspaceFolders: [{ uri: { scheme: 'file', fsPath: scratch } }],
			createFileSystemWatcher: () => ({ onDidChange: () => none, onDidCreate: () => none, onDidDelete: () => none, dispose() {} }),
		},
	};
	// CI runs these with Bun, which resolves modules by its own means.
	const load = Module._load;
	if (process.versions.bun) {
		require('bun:test').mock.module('vscode', () => fake);
	} else {
		Module._load = function (request, ...rest) {
			return request === 'vscode' ? fake : load.call(this, request, ...rest);
		};
	}
	const subscriptions = [];
	// The person's own registry settings must not change what the test sends.
	const home = process.env.HOME;
	process.env.HOME = scratch;
	const client = {
		check: async item => {
			assert.ok(stored.get('onlineAccepted'), 'nothing is sent before it is accepted');
			checked.push(item.name);
			return item.name === 'requests' ? { info: { exists: false } } : { info: { exists: true } };
		},
		batch: async items => items.map(item => (item.name === 'ms' ? ['MAL-1'] : [])),
		vulnerabilities: async () => [{ id: 'MAL-1', severity: 'MALICIOUS', summary: 'Bad' }],
	};
	const { activate } = require('../extension');
	const { ready } = activate({ subscriptions, workspaceState: { get: (key, fallback) => stored.get(key) ?? fallback, update: async (key, value) => stored.set(key, value) } }, { client, startDelay: 0 });
	await ready;
	Module._load = load;

	assert.strictEqual(context.get('rscode.dependencyGuard.hasNew'), true);
	assert.deepStrictEqual(tree.badge.value, 1);
	const manifest = path.join(scratch, 'web/package.json');
	assert.deepStrictEqual(diagnostics.get(manifest).map(entry => entry.message), ['expres: Typo of express']);

	const rows = tree.provider.getChildren();
	assert.deepStrictEqual(rows.map(node => tree.provider.getTreeItem(node).label), ['expres', 'requests', 'serde', '1 transitive package']);
	const [finding] = tree.provider.getChildren(rows[0]);
	assert.strictEqual(tree.provider.getTreeItem(finding).contextValue, 'finding');

	const lines = fs.readFileSync(manifest, 'utf8').split('\n');
	const document = { uri: { scheme: 'file', fsPath: manifest }, lineCount: lines.length, lineAt: line => ({ text: lines[line], range: range(line, 0, line, lines[line].length) }) };
	const shown = hover.provideHover(document, { line: lines.findIndex(line => line.includes('"expres"')) });
	assert.match(shown.contents.value, /Typo of express/);

	await commands.get('rscode.dependencyGuard.copyReport')();
	assert.match(copied, /^## New dependencies\n\n### Added\n\n- \*\*expres\*\*/);

	await commands.get('rscode.dependencyGuard.checkOnline')();
	assert.match(asked.at(-1)[1], /registry\.npmjs\.org.*api\.osv\.dev/);
	assert.strictEqual(stored.get('onlineAccepted'), undefined);
	assert.deepStrictEqual(checked, []);

	reply = 'Check Online';
	await commands.get('rscode.dependencyGuard.checkOnline')();
	assert.deepStrictEqual(checked.sort(), ['expres', 'requests', 'serde']);
	assert.strictEqual(tree.badge.value, 3);
	assert.match(diagnostics.get(path.join(scratch, 'api/requirements.txt'))[0].message, /Not found in the registry/);
	const [, , , along] = tree.provider.getChildren();
	assert.match(tree.provider.getTreeItem(tree.provider.getChildren(along)[0]).description, /malicious/);
	process.env.HOME = home;

	await commands.get('rscode.dependencyGuard.ignoreFinding')(finding);
	assert.strictEqual(diagnostics.has(manifest), false);
	assert.strictEqual(context.get('rscode.dependencyGuard.hasIgnored'), true);
	await commands.get('rscode.dependencyGuard.restoreIgnored')();
	assert.strictEqual(diagnostics.has(manifest), true);
	subscriptions.forEach(entry => entry.dispose());
});
