'use strict';
// The code files of a form through the vscode API: found by the names a language asks for, read from open documents
// first, and changed in one edit with the form.
const vscode = require('vscode');
const { languageOf } = require('./lib/code/index');

const MAX = 2 * 1024 * 1024;
const at = (uri, path) => uri.with({ path });

async function read(uri) {
	const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
	if (open) return open.getText();
	try {
		const stat = await vscode.workspace.fs.stat(uri);
		if (stat.size > MAX || stat.type & vscode.FileType.Directory) return undefined;
		return (await vscode.workspace.openTextDocument(uri)).getText();
	} catch { return undefined; }
}

const escapeGlob = name => name.replace(/[^\w.-]/g, '?');
async function search(uri, names, limit) {
	const folder = vscode.workspace.getWorkspaceFolder(uri);
	if (!folder || !names.length) return [];
	return vscode.workspace.findFiles(new vscode.RelativePattern(folder, `**/{${names.map(escapeGlob).join(',')}}`), '**/{node_modules,build,out,target,bin,obj,.git}/**', limit);
}

async function loadCode(uri, form) {
	const files = [];
	const take = async file => { const text = await read(file); if (text !== undefined && !files.some(other => other.path === file.path)) files.push({ path: file.path, text }); };
	for (const candidate of languageOf(form).candidates(uri.path, form)) {
		if (typeof candidate === 'string') { await take(at(uri, candidate)); continue; }
		// A Java class: beside the form, then by its package path anywhere in the folder.
		const name = `${candidate.java.split('.').at(-1).split('$')[0]}.java`;
		const wanted = `/${candidate.java.split('$')[0].replaceAll('.', '/')}.java`;
		const beside = vscode.Uri.joinPath(uri, '..', name);
		if (beside.path.endsWith(wanted)) await take(beside);
		if (!files.length) { const found = await search(uri, [name], 20); const best = found.find(file => file.path.endsWith(wanted)); if (best) await take(best); }
	}
	if (form.toolkit === 'qt' && !files.length) {
		// The class of the form can live in files of another name.
		const name = form.className.toLowerCase();
		for (const file of await search(uri, [`${name}.h`, `${name}.cpp`, `${form.className}.h`, `${form.className}.cpp`], 8)) await take(file);
	}
	return files;
}

/** The base classes of components that no catalog knows, from the files named after them and the form's own. */
async function loadBases(uri, form, classes) {
	const language = languageOf(form);
	const names = classes.slice(0, 40).flatMap(cls => ({ winforms: [`${cls}.cs`], fxml: [`${cls}.java`], swing: [`${cls}.java`] })[form.toolkit] ?? [`${cls}.h`, `${cls.toLowerCase()}.h`, `${cls}.hpp`, `${cls.replace(/^T/, '')}.h`]);
	const files = [...await loadCode(uri, form)];
	for (const file of await search(uri, [...new Set(names)], 80)) { const text = await read(file); if (text !== undefined) files.push({ path: file.path, text }); }
	return language.bases(files);
}

async function apply(document, edits, code, version, sources) {
	if (document.version !== version) return false;
	const change = new vscode.WorkspaceEdit();
	const put = (target, item) => change.replace(target.uri, new vscode.Range(target.positionAt(item.start), target.positionAt(item.end)), item.text);
	for (const item of edits) put(document, item);
	const touched = [];
	for (const path of new Set(code.map(item => item.path))) {
		const target = await vscode.workspace.openTextDocument(at(document.uri, path));
		if (target.getText() !== sources.find(source => source.path === path)?.text) return false;
		touched.push([target, target.version]);
		for (const item of code) if (item.path === path) put(target, item);
	}
	if (document.version !== version || touched.some(([target, before]) => target.version !== before)) return false;
	const shown = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs.map(tab => tab.input?.uri?.toString())));
	const background = touched.map(([target]) => target).filter(target => !target.isDirty && !shown.has(target.uri.toString()));
	if (!await vscode.workspace.applyEdit(change)) return false;
	// Save All leaves out a file without a tab, so its half of the change would be lost with the window.
	const unsaved = [];
	for (const target of background) {
		try { if (await target.save()) continue; } catch { /* Keep the edited document accessible below. */ }
		unsaved.push(target.fileName);
		try { await vscode.window.showTextDocument(target, { preview: false, preserveFocus: true }); } catch { /* Still report the file and save the others. */ }
	}
	// The workspace edit already succeeded. Returning false would prompt a second edit.
	if (unsaved.length) void vscode.window.showErrorMessage(`The form changes were applied. Save these files manually before closing the window: ${unsaved.join(', ')}`);
	return true;
}

async function show(uri, path, offset) {
	const document = await vscode.workspace.openTextDocument(at(uri, path));
	const position = document.positionAt(offset ?? 0);
	await vscode.window.showTextDocument(document, offset === undefined ? {} : { selection: new vscode.Range(position, position) });
}

module.exports = { loadCode, loadBases, apply, show };
