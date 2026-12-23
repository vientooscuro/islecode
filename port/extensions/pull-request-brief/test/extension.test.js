'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { activate } = require('../extension');
const { temporary, write, git, commit } = require('./helpers');

/** The exports of the sibling tools, as their activate returns them. */
function tools(storage) {
	const brief = name => require(`../../${name}/lib/brief`).brief;
	const apis = {
		'review-map': { brief: brief('review-map') },
		'affected-tests': { brief: options => brief('affected-tests')(undefined, options) },
		'dependency-guard': { brief: (root, options) => brief('dependency-guard')(root, { ...options, home: storage, env: {} }) },
		'migration-safety': { brief: brief('migration-safety') },
		worktrees: { brief: (root, options) => brief('worktrees')(root, { storage: path.join(storage, 'conflicts'), ...options }) },
		plans: { brief: brief('plans') },
	};
	return { getExtension: id => apis[id.slice(7)] && { activate: async () => apis[id.slice(7)] } };
}

function fake(root, storage) {
	const commands = new Map();
	const seen = { clipboard: '', messages: [], documents: [], asked: [], edits: 0, choice: undefined };
	const event = () => ({ dispose() {} });
	const plain = class {
		constructor(...values) {
			Object.assign(this, values);
		}
	};
	const untitled = content => {
		const document = { uri: { toString: () => 'untitled:1' }, isClosed: false, getText: () => content, positionAt: offset => offset, set: text => (content = text) };
		seen.documents.push(document);
		return document;
	};
	const vscode = {
		ProgressLocation: { Notification: 15 },
		Selection: class {
			constructor(start, end) {
				Object.assign(this, { start, end });
			}
		},
		extensions: tools(storage),
		env: { clipboard: { writeText: async value => (seen.clipboard = value) } },
		commands: {
			registerCommand: (id, run) => (commands.set(id, run), { dispose() {} }),
			executeCommand: async (id, request) => (id === '_isle.agents.quick' ? (seen.asked.push(request), request.stop ? undefined : seen.answer(request)) : undefined),
		},
		languages: { registerCodeLensProvider: (selector, provider) => ((seen.lenses = provider), { dispose() {} }) },
		EventEmitter: class {
			event = event;
			fire() {}
			dispose() {}
		},
		CodeLens: class {
			constructor(range, command) {
				Object.assign(this, { range, command });
			}
		},
		Range: plain,
		WorkspaceEdit: class {
			changes = [];
			replace(uri, range, text) {
				this.changes.push([range[0], range[1], text]);
			}
		},
		workspace: {
			workspaceFolders: [{ uri: { scheme: 'file', fsPath: root } }],
			getWorkspaceFolder: () => undefined,
			getConfiguration: () => ({ get: (key, value) => value, inspect: () => undefined }),
			textDocuments: seen.documents,
			openTextDocument: async ({ content }) => untitled(content),
			applyEdit: async ({ changes }) => {
				const [document] = seen.documents;
				document.set(changes.sort((a, b) => b[0] - a[0]).reduce((text, [start, end, value]) => text.slice(0, start) + value + text.slice(end), document.getText()));
				seen.edits++;
				return true;
			},
			onDidCloseTextDocument: event,
		},
		window: {
			activeTextEditor: undefined,
			onDidChangeActiveTextEditor: event,
			withProgress: (options, run) => run({ report() {} }, { onCancellationRequested: stop => (seen.cancel = stop) }),
			showTextDocument: async document => (vscode.window.activeTextEditor = { document }),
			showInformationMessage: async (message, ...items) => (seen.messages.push(message), items.find(item => item === seen.choice)),
			showErrorMessage: async message => void seen.messages.push(message),
			setStatusBarMessage() {},
		},
	};
	activate({ subscriptions: [] }, vscode);
	return { commands, seen, vscode };
}

test('composes from a real repository with the tools\' own exports', async t => {
	const root = temporary(t);
	const storage = temporary(t);
	git(root, 'init', '-q', '-b', 'main');
	commit(root, 'Base', {
		'.github/pull_request_template.md': '## Summary\n\n## Checklist\n\n- [ ] Done\n',
		'package.json': '{"name":"demo","version":"1.0.0"}\n',
		'src/index.js': 'export function read() {\n\treturn 1;\n}\n',
		'docs/plans/todo.md': '# Plan\n\n- [ ] Add the writer\n- [ ] Later\n',
	});
	git(root, 'switch', '-qc', 'feature');
	commit(root, 'Add the writer', {
		'src/index.js': 'export function read() {\n\treturn 2;\n}\nexport function write(value) {\n\treturn eval(value);\n}\n',
		'db/migrations/001_drop.sql': 'DROP TABLE users;\n',
		'schema.graphql': 'type Query { a: Int }\n',
		'package.json': '{"name":"demo","version":"1.0.0","dependencies":{"left-pad":"^1.3.0"}}\n',
		'docs/plans/todo.md': '# Plan\n\n- [x] Add the writer\n- [ ] Later\n',
	});
	git(root, 'switch', '-q', 'main');
	commit(root, 'Change on main', { 'src/index.js': 'export function read() {\n\treturn 3;\n}\n' });
	git(root, 'switch', '-q', 'feature');
	write(root, { 'notes.txt': 'uncommitted\n' });
	const before = git(root, 'status', '--porcelain');

	const { commands, seen } = fake(root, storage);
	const document = await commands.get('rscode.pullRequestBrief.compose')();
	assert.ok(document, seen.messages.join('\n'));
	const out = document.getText();
	assert.match(out, /^## Summary\n\n_Summary:/);
	assert.match(out, /## Checklist\n\n- \[ \] Done/);
	assert.match(out, /## Read Closely[\s\S]*`src\/index\.js:\d+`/);
	assert.match(out, /Not tested on this state of the code\./);
	assert.match(out, /`left-pad`/);
	assert.match(out, /Migration `db\/migrations\/001_drop\.sql`/);
	assert.match(out, /## API or Schema Changes/);
	assert.match(out, /## Conflicts With the Default Branch[\s\S]*`src\/index\.js`/);
	assert.match(out, /## Plan Steps Completed\n\n- `Add the writer` \(`docs\/plans\/todo\.md:3`\)/);
	assert.match(out, /## Commits\n\n- `[0-9a-f]+` `Add the writer`/);
	assert.ok(!out.includes('Change on main'));
	assert.ok(!out.includes('Not checked'), out);
	assert.equal(git(root, 'status', '--porcelain'), before);

	await commands.get('rscode.pullRequestBrief.copy')();
	assert.equal(seen.clipboard, out);
});

test('says when there is nothing to describe', async t => {
	const root = temporary(t);
	git(root, 'init', '-q', '-b', 'main');
	commit(root, 'Base', { 'a.txt': 'a\n' });
	const { commands, seen } = fake(root, temporary(t));
	assert.equal(await commands.get('rscode.pullRequestBrief.compose')(), undefined);
	assert.deepEqual(seen.messages, ['There are no changes to describe.']);
});

test('a recorded run counts only for the state it ran on', async t => {
	const root = temporary(t);
	git(root, 'init', '-q', '-b', 'main');
	commit(root, 'Base', { 'a.js': '1\n' });
	write(root, { 'a.js': '2\n' });
	const head = git(root, 'rev-parse', 'HEAD').trim();
	const { fingerprint } = require('../../affected-tests/lib/repo');
	const last = { root, base: head, head, fingerprint: await fingerprint(root, head), label: 'uncommitted changes', changed: 1, uncovered: [], passed: true, steps: [{ command: 'node --test', exit: 0 }] };
	const { commands, vscode } = fake(root, temporary(t));
	const api = { brief: options => require('../../affected-tests/lib/brief').brief(last, options) };
	vscode.extensions = { getExtension: id => (id === 'rscode.affected-tests' ? { activate: async () => api } : undefined) };
	const compose = async () => (await commands.get('rscode.pullRequestBrief.compose')()).getText();
	assert.match(await compose(), /Passed on this working tree[\s\S]*`node --test`/);
	write(root, { 'a.js': '3\n' });
	assert.match(await compose(), /Not tested on this state of the code\. The last recorded run/);
});

/** A composed brief of a branch with one commit, its summary not written yet. */
async function draft(t) {
	const root = temporary(t);
	git(root, 'init', '-q', '-b', 'main');
	commit(root, 'Base', { 'a.js': '1\n' });
	git(root, 'switch', '-qc', 'feature');
	commit(root, 'Change a', { 'a.js': '2\n' });
	const made = fake(root, temporary(t));
	made.vscode.extensions = { getExtension: () => undefined };
	const document = await made.commands.get('rscode.pullRequestBrief.compose')();
	made.seen.messages.length = 0;
	return { ...made, root, document, summarize: made.commands.get('rscode.pullRequestBrief.summarize') };
}

test('an agent writes the summary at the placeholder, as one edit', async t => {
	const { seen, document, summarize } = await draft(t);
	const [lens] = seen.lenses.provideCodeLenses(document);
	assert.equal(lens.command.title, 'Write Summary with Agent');
	const before = document.getText();
	seen.answer = ({ purpose, prompt }) => {
		assert.equal(purpose, 'pullRequest');
		assert.match(prompt, /\* Change a[\s\S]*-1\n\+2\n/);
		assert.equal(document.getText(), before, 'nothing changes before the answer');
		return 'Use two\n\nOne was not enough.';
	};
	await summarize(...lens.command.arguments);
	assert.equal(seen.edits, 1);
	assert.ok(document.getText().startsWith('<!-- Suggested title: Use two -->\n\nOne was not enough.\n\n## What Changed'), document.getText());
	assert.deepEqual(seen.lenses.provideCodeLenses(document), []);
	await summarize();
	assert.equal(seen.asked.length, 1, 'a written summary is not replaced');
});

test('a refusal, a stop and an error leave the brief as it is', async t => {
	const { seen, document, summarize } = await draft(t);
	const before = document.getText();
	seen.answer = () => null;
	await summarize();
	assert.deepEqual(seen.messages, []);
	seen.answer = () => Promise.reject(new Error('Codex is not installed.'));
	await summarize();
	assert.deepEqual(seen.messages, ['Pull Request Brief: Codex is not installed.']);
	seen.answer = () => {
		seen.cancel();
		return 'Late\n\nLate.';
	};
	await summarize();
	assert.deepEqual(seen.asked.at(-1), { purpose: 'pullRequest', stop: true });
	assert.equal(seen.messages.length, 1);
	assert.equal(document.getText(), before);
	assert.equal(seen.edits, 0);
});

test('a summary typed meanwhile stays, and the other one can be copied', async t => {
	const { seen, document, summarize } = await draft(t);
	seen.choice = 'Copy';
	seen.answer = () => {
		document.set('My own summary.\n');
		return 'Title\n\nThe other one.';
	};
	await summarize();
	assert.equal(document.getText(), 'My own summary.\n');
	assert.equal(seen.clipboard, 'The other one.');
});

test('uncommitted work alone has no summary', async t => {
	const { seen, root, summarize } = await draft(t);
	git(root, 'reset', '-q', '--soft', 'main');
	await summarize();
	assert.equal(seen.asked.length, 0);
	assert.match(seen.messages[0], /^Commit your changes first/);
});
