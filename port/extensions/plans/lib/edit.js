'use strict';
// Ticking: exactly the character between the brackets, through a WorkspaceEdit.
const { parse, locate } = require('./parse');

function replacement(vscode, edit, uri, task, checked) {
	edit.replace(uri, new vscode.Range(task.line, task.column, task.line, task.column + 1), checked ? 'x' : ' ');
}

/** `changes` are `{key: {line, text, nth}, checked}`; false when the file no longer has one of them. */
async function setChecked(vscode, uri, changes) {
	const document = await vscode.workspace.openTextDocument(uri);
	const plan = parse(document.getText());
	const edit = new vscode.WorkspaceEdit();
	let edits = 0;
	let found = true;
	for (const { key, checked } of changes) {
		const task = locate(plan, key);
		if (!task) {
			found = false;
		} else if (task.checked !== checked) {
			replacement(vscode, edit, uri, task, checked);
			edits++;
		}
	}
	if (edits) {
		const dirty = document.isDirty;
		if (!(await vscode.workspace.applyEdit(edit))) {
			return false;
		}
		// Agents read the disk; text the person had not saved stays theirs to save.
		if (!dirty) {
			await document.save();
		}
	}
	return found;
}

module.exports = { setChecked, replacement };
