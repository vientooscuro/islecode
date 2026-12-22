'use strict';
// In a Markdown editor: the lens on headings with open tasks, toggle, copy and fold.
const { parse, nextTask, inSection, label } = require('./parse');
const { replacement } = require('./edit');

const LIMIT = 1024 * 1024;

function parser() {
	const cache = new WeakMap();
	return document => {
		let entry = cache.get(document);
		if (entry?.version !== document.version) {
			const text = document.getText();
			entry = { version: document.version, plan: parse(text.length > LIMIT ? '' : text) };
			cache.set(document, entry);
		}
		return entry.plan;
	};
}

function lensProvider(vscode, planOf) {
	return {
		provideCodeLenses(document) {
			const plan = planOf(document);
			return plan.sections.flatMap((section, index) => {
				const next = section.done < section.total && nextTask(plan, task => inSection(plan, task, index));
				if (!next) {
					return [];
				}
				const range = new vscode.Range(section.line, 0, section.line, 0);
				const text = label(next.text);
				return [
					new vscode.CodeLens(range, {
						title: `${section.done} of ${section.total} · Next: ${text.length > 60 ? `${text.slice(0, 59)}…` : text}`,
						command: 'rscode.plans.revealLine',
						arguments: [document.uri, next.line],
					}),
					new vscode.CodeLens(range, { title: 'Copy Next Step', command: 'rscode.plans.copyNextStep', arguments: [{ uri: document.uri, line: section.line }] }),
				];
			});
		},
	};
}

/** Toggles the tasks on the selected lines: all get ticked unless all are. */
async function toggle(vscode, planOf) {
	const editor = vscode.window.activeTextEditor;
	if (!editor) {
		return;
	}
	const { document } = editor;
	const tasks = planOf(document).tasks.filter(task => editor.selections.some(({ start, end }) => task.line >= start.line && task.line <= end.line));
	if (!tasks.length) {
		void vscode.window.showInformationMessage('There is no task on this line.');
		return;
	}
	const checked = tasks.some(task => !task.checked);
	const edit = new vscode.WorkspaceEdit();
	for (const task of tasks) {
		replacement(vscode, edit, document.uri, task, checked);
	}
	await vscode.workspace.applyEdit(edit);
}

/** The next open task at a line: in the innermost section that has one, else in the file. */
function nextAt(plan, line) {
	const chain = plan.sections.map((section, index) => ({ section, index })).filter(({ section }) => section.line <= line);
	for (let at = chain.at(-1)?.index ?? -1; at >= 0; at = plan.sections[at].parent) {
		const task = nextTask(plan, candidate => inSection(plan, candidate, at));
		if (task) {
			return task;
		}
	}
	return nextTask(plan);
}

async function foldFinished(vscode, planOf) {
	const editor = vscode.window.activeTextEditor;
	if (!editor) {
		return;
	}
	// The top heading stays open: folding it would hide the whole file.
	const lines = planOf(editor.document).sections.filter(section => section.level > 1 && section.total && section.done === section.total).map(section => section.line);
	if (lines.length) {
		await vscode.commands.executeCommand('editor.fold', { selectionLines: lines, levels: 1, direction: 'down' });
	} else {
		void vscode.window.showInformationMessage('No section is finished.');
	}
}

module.exports = { parser, lensProvider, toggle, nextAt, foldFinished };
