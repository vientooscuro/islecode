'use strict';
// activate against a small fake of the API, over a scratch folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { activate } = require('../extension');
const { copyText, LIMIT } = require('../lib/agent');
const { parse } = require('../lib/parse');

const disposable = { dispose: () => {} };
const event = () => () => disposable;

function fake(root) {
	const state = { commands: new Map(), documents: new Map(), clipboard: '', saved: 0, executed: [] };
	const uri = file => ({ scheme: 'file', fsPath: file });
	const document = file => {
		if (!state.documents.has(file)) {
			const doc = {
				uri: uri(file),
				text: fs.readFileSync(file, 'utf8'),
				version: 1,
				isDirty: false,
				getText: () => doc.text,
				save: async () => {
					fs.writeFileSync(file, doc.text);
					doc.isDirty = false;
					state.saved++;
				},
			};
			state.documents.set(file, doc);
		}
		return state.documents.get(file);
	};
	const vscode = {
		TreeItem: class {
			constructor(label, collapsibleState) {
				Object.assign(this, { label, collapsibleState });
			}
		},
		TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
		TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
		ThemeIcon: class {},
		ThemeColor: class {},
		MarkdownString: class {
			value = '';
			appendText(text) {
				this.value += text;
			}
		},
		EventEmitter: class {
			event = event();
			fire() {}
		},
		Range: class {
			constructor(line, column, endLine, endColumn) {
				this.start = { line, column };
				this.end = { line: endLine, column: endColumn };
			}
		},
		CodeLens: class {
			constructor(range, command) {
				Object.assign(this, { range, command });
			}
		},
		RelativePattern: class {},
		WorkspaceEdit: class {
			edits = [];
			replace(target, range, text) {
				this.edits.push({ target, range, text });
			}
		},
		Uri: { file: uri },
		languages: { registerCodeLensProvider: (selector, provider) => ((state.lenses = provider), disposable) },
		env: { clipboard: { writeText: async text => void (state.clipboard = text) } },
		commands: {
			registerCommand: (id, run) => (state.commands.set(id, run), disposable),
			executeCommand: async (...args) => void state.executed.push(args),
		},
		window: {
			createTreeView: (id, options) => {
				state.options = options;
				return (state.view = { visible: true, onDidChangeVisibility: event(), onDidChangeCheckboxState: listener => ((state.tick = listener), disposable), dispose: () => {} });
			},
			withProgress: (options, run) => (state.loaded = run()),
			setStatusBarMessage: () => {},
			showInformationMessage: () => {},
			showWarningMessage: () => {},
		},
		workspace: {
			workspaceFolders: [{ uri: uri(root) }],
			get textDocuments() {
				return [...state.documents.values()];
			},
			getConfiguration: () => ({ get: () => undefined }),
			findFiles: async () => fs.readdirSync(root).filter(name => name.endsWith('.md')).map(name => uri(path.join(root, name))),
			createFileSystemWatcher: () => ({ onDidCreate: event(), onDidChange: event(), onDidDelete: event(), dispose: () => {} }),
			onDidChangeTextDocument: event(),
			openTextDocument: async target => document(target.fsPath),
			asRelativePath: target => path.relative(root, target.fsPath),
			applyEdit: async edit => {
				for (const { target, range, text } of edit.edits) {
					const doc = document(target.fsPath);
					const parts = doc.text.split(/(\r\n|\n)/);
					const line = parts[range.start.line * 2];
					parts[range.start.line * 2] = line.slice(0, range.start.column) + text + line.slice(range.end.column);
					doc.text = parts.join('');
					doc.isDirty = true;
					doc.version++;
				}
				return true;
			},
		},
	};
	return { vscode, state, document };
}

test('the tree lists a plan, a tick changes one character and a step is copied', async () => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plans-ext-')));
	const file = path.join(root, 'PLAN.md');
	const before = '# Plan\r\n\r\n## One\r\nContext.\r\n- [x] a\r\n- [ ] b\r\n  detail\r\n- [ ] b\r\n';
	fs.writeFileSync(file, before);
	try {
		const { vscode, state } = fake(root);
		const context = { subscriptions: [] };
		activate(context, vscode);
		await state.loaded;
		const provider = state.options.treeDataProvider;
		assert.strictEqual(state.options.manageCheckboxStateManually, true);
		const [group] = provider.getChildren();
		const [plan] = provider.getChildren(group);
		assert.match(provider.getTreeItem(plan).description, /^1 of 3 · 0m · b$/);
		const [section] = provider.getChildren(plan);
		const tasks = provider.getChildren(section);
		assert.deepStrictEqual(tasks.map(node => provider.getTreeItem(node).checkboxState), [1, 0, 0]);

		await state.commands.get('rscode.plans.copyNextStep')(plan);
		assert.match(state.clipboard, /`PLAN\.md` \(line 6\)[\s\S]*Section: Plan > One\n\nContext\.\n\n- \[ \] b\n {2}detail$/);

		state.clipboard = '';
		await state.commands.get('rscode.plans.sendNextStep')(plan);
		const attach = { label: 'Plan: PLAN.md:6', text: 'Section: Plan > One\n\nContext.\n\n- [ ] b\n  detail', draft: 'Do the next step of the plan in `PLAN.md` (line 6). Tick its box when it is done.' };
		assert.deepStrictEqual([state.executed.at(-1), state.clipboard], [['_isle.agents.attach', attach], '']);

		// The second of two equal tasks.
		await state.tick({ items: [[tasks[2], 1]] });
		assert.strictEqual(fs.readFileSync(file, 'utf8'), before.replace(/- \[ \] b\r\n$/, '- [x] b\r\n'));
		assert.strictEqual(state.saved, 1);

		const lenses = state.lenses.provideCodeLenses(state.documents.get(file));
		assert.strictEqual(lenses[0].command.title, '2 of 3 · Next: b');
		context.subscriptions.forEach(item => item.dispose());
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('the copied step is bounded', () => {
	const text = `# P\n${'word '.repeat(2000)}\n- [ ] a\n${'  more\n'.repeat(2000)}`;
	const plan = parse(text);
	assert.ok(copyText('p.md', text, plan, plan.tasks[0]).length <= LIMIT + 10);
});

test('toggle ticks the selected tasks and fold takes the finished sections', async () => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plans-editor-')));
	const file = path.join(root, 'PLAN.md');
	fs.writeFileSync(file, '# P\n## Done\n- [x] a\n## Open\n- [x] b\n- [ ] c\n');
	try {
		const { vscode, state, document } = fake(root);
		const context = { subscriptions: [] };
		activate(context, vscode);
		await state.loaded;
		const doc = document(file);
		const select = (from, to) => (vscode.window.activeTextEditor = { document: doc, selections: [{ start: { line: from }, end: { line: to } }] });

		select(4, 5);
		await state.commands.get('rscode.plans.toggleTask')();
		assert.strictEqual(doc.text, '# P\n## Done\n- [x] a\n## Open\n- [x] b\n- [x] c\n');
		await state.commands.get('rscode.plans.toggleTask')();
		assert.strictEqual(doc.text, '# P\n## Done\n- [x] a\n## Open\n- [ ] b\n- [ ] c\n');

		await state.commands.get('rscode.plans.foldFinished')();
		assert.deepStrictEqual(state.executed.at(-1), ['editor.fold', { selectionLines: [1], levels: 1, direction: 'down' }]);
		context.subscriptions.forEach(item => item.dispose());
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
