'use strict';
// The commands of the extension and what the page asks of the host that needs the vscode API: versions, new models,
// validation, comparison and subclass generation. The logic is in lib; this file asks, reads, writes and shows.
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const vscode = require('vscode');
const { editors } = require('./editor');

const VIEW_TYPE = 'rscode.coredata';
const encoder = new TextEncoder();

let collection;
let usageChannel;

const lib = name => require(`./lib/${name}`);
const toUri = value => (value instanceof vscode.Uri ? value : value?.resourceUri instanceof vscode.Uri ? value.resourceUri : undefined);

function activeModelUri() {
	const input = vscode.window.tabGroups?.activeTabGroup?.activeTab?.input;
	if (input?.uri && input.viewType === VIEW_TYPE) {
		return input.uri;
	}
	const any = [...editors.values()].find(editor => editor.panel.active);
	return any?.document.uri;
}

function need(uri, message = 'Open a Core Data model first.') {
	const found = uri ?? activeModelUri();
	if (!found) {
		throw new Error(message);
	}
	return found;
}

/** The version folder and, when it sits in a `.xcdatamodeld`, the folder of all versions. */
function locations(contentsUri) {
	const version = vscode.Uri.joinPath(contentsUri, '..');
	const models = vscode.Uri.joinPath(version, '..');
	return { version, models: path.posix.basename(models.path).endsWith('.xcdatamodeld') ? models : undefined, name: path.posix.basename(version.path) };
}

async function readText(uri) {
	return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
}

async function exists(uri) {
	try {
		await vscode.workspace.fs.stat(uri);
		return true;
	} catch {
		return false;
	}
}

async function versionInfo(contentsUri) {
	const { versions } = { versions: lib('versions') };
	const { version, models, name } = locations(contentsUri);
	if (!models) {
		return { names: [name], current: name, active: name, versioned: false, model: path.posix.basename(version.path) };
	}
	const listing = await vscode.workspace.fs.readDirectory(models);
	const names = versions.versionNames(listing.map(([entry]) => entry));
	let current;
	try {
		current = versions.currentVersion(await readText(vscode.Uri.joinPath(models, '.xccurrentversion')));
	} catch {
		current = undefined;
	}
	return { names, current: names.includes(current) ? current : names[0], active: name, versioned: true, model: path.posix.basename(models.path) };
}

/** A folder this extension writes into must be in a workspace folder, symlinks resolved. */
async function requireInside(uri, what) {
	const folders = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
	if (uri.scheme !== 'file' || !(await lib('paths').insideWorkspace(uri.fsPath, folders))) {
		throw new Error(`${what} must be inside a workspace folder.`);
	}
}

/** The final paths, checked right before the edit that writes them (after any question to the person). */
async function checkWrites(uris) {
	const folders = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
	for (const uri of uris) {
		if (uri.scheme !== 'file') {
			throw new Error('Only files on disk are written.');
		}
		await lib('paths').checkWritePath(uri.fsPath, folders);
	}
}

function requireTrust(action) {
	if (!vscode.workspace.isTrusted) {
		throw new Error(`${action} runs Xcode's tools or writes files, so it needs a trusted workspace.`);
	}
}

const guard = async work => {
	try {
		return await work();
	} catch (error) {
		void vscode.window.showErrorMessage(error?.message ?? String(error));
		return undefined;
	}
};

const open = (uri, column) => vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE, column ? { viewColumn: column } : undefined);

async function openModel(context, arg) {
	return guard(async () => {
		const uri = toUri(arg);
		if (!uri || uri.scheme !== 'file') {
			throw new Error('Choose a .xcdatamodeld or .xcdatamodel folder.');
		}
		const { versions } = { versions: lib('versions') };
		if (uri.path.endsWith('.xcdatamodel')) {
			await open(vscode.Uri.joinPath(uri, 'contents'));
			return;
		}
		if (!uri.path.endsWith('.xcdatamodeld')) {
			throw new Error('Choose a .xcdatamodeld or .xcdatamodel folder.');
		}
		const listing = await vscode.workspace.fs.readDirectory(uri);
		const names = versions.versionNames(listing.map(([entry]) => entry));
		if (names.length === 0) {
			throw new Error('The folder holds no model version.');
		}
		let current;
		try {
			current = versions.currentVersion(await readText(vscode.Uri.joinPath(uri, '.xccurrentversion')));
		} catch {
			current = undefined;
		}
		await open(vscode.Uri.joinPath(uri, names.includes(current) ? current : names[0], 'contents'));
	});
}

async function xcodeVersions() {
	if (process.platform !== 'darwin') return {};
	const { capture } = lib('exec');
	try {
		const developer = (await capture('/usr/bin/xcode-select', ['-p'], { timeoutMs: 10000 })).stdout.trim();
		const info = path.join(developer, '..', 'PlugIns', 'IDEModelFoundation.framework', 'Versions', 'A', 'Resources', 'Info.plist');
		const tools = (await capture('/usr/bin/plutil', ['-extract', 'CFBundleVersion', 'raw', '-o', '-', info], { timeoutMs: 10000 })).stdout.trim();
		const system = (await capture('/usr/bin/sw_vers', ['-buildVersion'], { timeoutMs: 10000 })).stdout.trim();
		return { toolsVersion: /^[0-9A-Za-z.]{1,24}$/.test(tools) ? tools : '1', systemVersion: /^[0-9A-Za-z.]{1,24}$/.test(system) ? system : '1' };
	} catch {
		return { toolsVersion: '1', systemVersion: '1' };
	}
}

async function newModel(context, arg) {
	return guard(async () => {
		const { newModelFiles, isModelName } = lib('new-model');
		let folder = toUri(arg);
		folder ??= vscode.workspace.workspaceFolders?.[0]?.uri;
		if (!folder) {
			throw new Error('Choose a folder inside the workspace.');
		}
		requireTrust('Creating a model');
		await requireInside(folder, 'The folder');
		const name = await vscode.window.showInputBox({ title: 'New Core Data Model', prompt: 'Model name', value: 'Model', validateInput: value => (isModelName(value) ? undefined : 'Use letters, digits, spaces, dashes and underscores, starting with a letter or underscore.') });
		if (name === undefined) {
			return;
		}
		const language = await vscode.window.showQuickPick(['Swift', 'Objective-C'], { title: 'Model Language' });
		if (language === undefined) {
			return;
		}
		if (await exists(vscode.Uri.joinPath(folder, `${name}.xcdatamodeld`))) {
			throw new Error(`${name}.xcdatamodeld already exists there.`);
		}
		const files = newModelFiles(name, { language, ...(await xcodeVersions()) });
		const change = new vscode.WorkspaceEdit();
		const targets = Object.keys(files).map(relative => vscode.Uri.joinPath(folder, relative));
		await checkWrites(targets);
		Object.values(files).forEach((text, index) => change.createFile(targets[index], { contents: encoder.encode(text), ignoreIfExists: true }));
		if (!(await vscode.workspace.applyEdit(change))) {
			throw new Error('The model could not be created.');
		}
		await open(vscode.Uri.joinPath(folder, `${name}.xcdatamodeld`, `${name}.xcdatamodel`, 'contents'));
	});
}

async function switchVersion(context, arg, requested) {
	return guard(async () => {
		const uri = need(toUri(arg));
		const info = await versionInfo(uri);
		const { models } = locations(uri);
		if (!models) {
			throw new Error('This model has one version.');
		}
		let chosen = requested;
		if (typeof chosen !== 'string') {
			const picked = await vscode.window.showQuickPick(info.names.map(name => ({ label: name.replace(/\.xcdatamodel$/, ''), description: [name === info.current ? 'current' : '', name === info.active ? 'shown' : ''].filter(Boolean).join(', '), name })), { title: 'Switch Model Version' });
			chosen = picked?.name;
		}
		if (!chosen || chosen === info.active) {
			return;
		}
		if (!lib('versions').isVersionName(chosen) || !info.names.includes(chosen)) {
			throw new Error(`"${chosen}" is not a version of ${info.model}.`);
		}
		await open(vscode.Uri.joinPath(models, chosen, 'contents'));
	});
}

async function addVersion(context, arg) {
	return guard(async () => {
		const versions = lib('versions');
		const uri = need(toUri(arg));
		const { models, name: active } = locations(uri);
		if (!models) {
			throw new Error('Versions need a .xcdatamodeld folder.');
		}
		requireTrust('Adding a version');
		await requireInside(models, 'The model folder');
		const info = await versionInfo(uri);
		const suggestion = versions.nextVersionName(info.names, active).replace(/\.xcdatamodel$/, '');
		const typed = await vscode.window.showInputBox({ title: 'Add Model Version', prompt: `Name of the new version, based on ${active.replace(/\.xcdatamodel$/, '')}`, value: suggestion, validateInput: value => (versions.isVersionName(`${value}.xcdatamodel`) && !info.names.includes(`${value}.xcdatamodel`) ? undefined : 'Use a name that is not taken, without slashes.') });
		if (typed === undefined) {
			return;
		}
		const name = `${typed}.xcdatamodel`;
		const text = (await vscode.workspace.openTextDocument(uri)).getText();
		const change = new vscode.WorkspaceEdit();
		await checkWrites([vscode.Uri.joinPath(models, name, 'contents'), vscode.Uri.joinPath(models, '.xccurrentversion')]);
		change.createFile(vscode.Uri.joinPath(models, name, 'contents'), { contents: encoder.encode(text), ignoreIfExists: false });
		if (!(await exists(vscode.Uri.joinPath(models, '.xccurrentversion')))) {
			change.createFile(vscode.Uri.joinPath(models, '.xccurrentversion'), { contents: encoder.encode(versions.withCurrentVersion('', info.current)), ignoreIfExists: true });
		}
		if (!(await vscode.workspace.applyEdit(change))) {
			throw new Error('The version could not be created.');
		}
		await editors.get(uri.toString())?.refreshVersions();
		const next = await vscode.window.showInformationMessage(`Added ${typed}. Xcode's project lists each version of a model: add it to the project too.`, 'Open', 'Set as Current');
		if (next === 'Open') {
			await open(vscode.Uri.joinPath(models, name, 'contents'));
		} else if (next === 'Set as Current') {
			await setCurrentVersion(context, vscode.Uri.joinPath(models, name, 'contents'));
		}
	});
}

async function setCurrentVersion(context, arg) {
	return guard(async () => {
		const versions = lib('versions');
		const uri = need(toUri(arg));
		const { models, name } = locations(uri);
		if (!models) {
			throw new Error('Versions need a .xcdatamodeld folder.');
		}
		requireTrust('Changing the current version');
		await requireInside(models, 'The model folder');
		const file = vscode.Uri.joinPath(models, '.xccurrentversion');
		await checkWrites([file]);
		const change = new vscode.WorkspaceEdit();
		if (await exists(file)) {
			const document = await vscode.workspace.openTextDocument(file);
			const next = versions.withCurrentVersion(document.getText(), name);
			if (next === document.getText()) {
				void vscode.window.showInformationMessage(`${name.replace(/\.xcdatamodel$/, '')} is the current version already.`);
				return;
			}
			change.replace(file, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), next);
		} else {
			change.createFile(file, { contents: encoder.encode(versions.withCurrentVersion('', name)), ignoreIfExists: true });
		}
		if (!(await vscode.workspace.applyEdit(change))) {
			throw new Error('.xccurrentversion could not be changed.');
		}
		for (const editor of editors.values()) {
			await editor.refreshVersions();
		}
		void vscode.window.showInformationMessage(`${name.replace(/\.xcdatamodel$/, '')} is the current version. Xcode's project keeps the same choice in its version group.`);
	});
}

function toolsAvailable() {
	return process.platform === 'darwin' && vscode.workspace.isTrusted;
}

async function compareVersions(context, arg) {
	return guard(async () => {
		const versions = lib('versions');
		const { open: openModel, plain } = lib('model');
		const uri = need(toUri(arg));
		const { models } = locations(uri);
		if (!models) {
			throw new Error('Comparison needs a .xcdatamodeld folder with two versions.');
		}
		const info = await versionInfo(uri);
		if (info.names.length < 2) {
			throw new Error('The model has one version only.');
		}
		const items = info.names.map(name => ({ label: name.replace(/\.xcdatamodel$/, ''), description: name === info.current ? 'current' : '', name }));
		const from = await vscode.window.showQuickPick(items, { title: 'Compare: From Version', placeHolder: 'The older version' });
		if (!from) {
			return;
		}
		const to = await vscode.window.showQuickPick(items.filter(item => item.name !== from.name), { title: `Compare ${from.label} With`, placeHolder: 'The newer version' });
		if (!to) {
			return;
		}
		const documents = await Promise.all([from, to].map(item => vscode.workspace.openTextDocument(vscode.Uri.joinPath(models, item.name, 'contents'))));
		const [a, b] = documents.map(document => plain(openModel(document.getText())));
		let exact;
		let note = '';
		if (documents.some(document => document.isDirty)) {
			note = '\n\nSave both versions to let Core Data check the migration; this answer is from the rules only.';
		} else if (toolsAvailable()) {
			exact = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Asking Core Data about the migration' }, async () => {
				try {
					const momc = lib('momc');
					return await momc.withCompiled(documents.map(document => vscode.Uri.joinPath(document.uri, '..').fsPath), ([x, y]) => momc.migrationCheck(x, y, { cacheDir: path.join(context.globalStorageUri.fsPath, 'tools'), source: path.join(context.extensionPath, 'lib', 'migrate-check.swift') }));
				} catch (error) {
					note = `\n\nCore Data could not be asked (${error.message}); this answer is from the rules only.`;
					return undefined;
				}
			});
			if (exact?.result === 'error') {
				note = `\n\nCore Data could not be asked (${exact.message}); this answer is from the rules only.`;
				exact = undefined;
			}
		}
		const document = await vscode.workspace.openTextDocument({ language: 'plaintext', content: `${versions.report(from.label, to.label, a, b, exact)}${note}\n` });
		await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: true });
	});
}

async function generateSubclasses(context, arg) {
	return guard(async () => {
		requireTrust('Creating subclasses');
		const { open: openModel, plain } = lib('model');
		const { generatable, generateEntity, KIND } = lib('codegen');
		const uri = need(toUri(arg));
		const document = await vscode.workspace.openTextDocument(uri);
		const model = plain(openModel(document.getText()));
		const candidates = generatable(model);
		if (candidates.length === 0) {
			throw new Error('No entity has a class name.');
		}
		const modelName = path.posix.basename(locations(uri).models?.path ?? locations(uri).version.path).replace(/\.xcdatamodeld?$/, '');
		const picks = await vscode.window.showQuickPick(candidates.map(entity => ({ label: entity.name, description: KIND[entity.attrs.codeGenerationType ?? 'none'], detail: entity.attrs.codeGenerationType === 'class' ? 'Built with the project already: a copy here duplicates the class.' : undefined, picked: (entity.attrs.codeGenerationType ?? 'none') !== 'class' })), { canPickMany: true, title: 'Create NSManagedObject Subclass', placeHolder: 'Entities' });
		if (!picks || picks.length === 0) {
			return;
		}
		const language = await vscode.window.showQuickPick(['Swift', 'Objective-C'], { title: 'Language', placeHolder: model.attrs.sourceLanguage ?? 'Swift' });
		if (!language) {
			return;
		}
		const folders = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'Choose Folder', defaultUri: locations(uri).models ? vscode.Uri.joinPath(locations(uri).models, '..') : undefined });
		const target = folders?.[0];
		if (!target) {
			return;
		}
		await requireInside(target, 'The folder');
		const files = picks.flatMap(pick => generateEntity(model, pick.label, { language, modelName }));
		const existing = [];
		for (const file of files) {
			if (await exists(vscode.Uri.joinPath(target, file.name))) {
				existing.push(file.name);
			}
		}
		const handWritten = existing.filter(name => /CoreDataClass\.(swift|h|m)$/.test(name));
		const overwritable = new Set(existing.filter(name => !handWritten.includes(name)));
		if (overwritable.size > 0) {
			const answer = await vscode.window.showWarningMessage(`${overwritable.size} property file${overwritable.size === 1 ? '' : 's'} already exist${overwritable.size === 1 ? 's' : ''} and will be replaced: ${[...overwritable].slice(0, 3).join(', ')}${overwritable.size > 3 ? ', ...' : ''}`, { modal: true }, 'Replace');
			if (answer !== 'Replace') {
				return;
			}
		}
		const change = new vscode.WorkspaceEdit();
		const written = [];
		for (const file of files) {
			if (!/^[A-Za-z0-9_]+\+CoreData(Class|Properties)\.(swift|h|m)$/.test(file.name)) {
				throw new Error('A generated file name is not one checked segment.');
			}
		}
		await checkWrites(files.filter(file => !handWritten.includes(file.name)).map(file => vscode.Uri.joinPath(target, file.name)));
		for (const file of files) {
			if (handWritten.includes(file.name)) {
				continue; // a class file may hold the person's code: never replaced
			}
			change.createFile(vscode.Uri.joinPath(target, file.name), { contents: encoder.encode(file.text), overwrite: overwritable.has(file.name), ignoreIfExists: false });
			written.push(file.name);
		}
		if (!(await vscode.workspace.applyEdit(change))) {
			throw new Error('The files could not be written.');
		}
		const skipped = handWritten.length > 0 ? ` Left alone because they exist: ${handWritten.join(', ')}.` : '';
		void vscode.window.showInformationMessage(`Created ${written.length} file${written.length === 1 ? '' : 's'}.${skipped}`);
		if (written.length > 0) {
			await vscode.window.showTextDocument(vscode.Uri.joinPath(target, written[0]), { preview: false });
		}
	});
}

async function validate(context, arg) {
	return guard(async () => {
		requireTrust('Validation');
		if (process.platform !== 'darwin') {
			throw new Error('Validation needs Xcode (momc) on macOS.');
		}
		const momc = lib('momc');
		const { open: openModel } = lib('model');
		const uri = need(toUri(arg));
		const document = await vscode.workspace.openTextDocument(uri);
		const parsed = openModel(document.getText());
		const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'rscode-coredata-'));
		let result;
		try {
			const folder = path.join(scratch, path.posix.basename(locations(uri).version.path));
			await fs.mkdir(folder);
			await fs.writeFile(path.join(folder, 'contents'), document.getText());
			result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Validating the Core Data model' }, () => momc.validate(folder));
		} finally {
			await fs.rm(scratch, { recursive: true, force: true });
		}
		collection ??= vscode.languages.createDiagnosticCollection('Core Data');
		const diagnostics = result.items.map(item => {
			const range = momc.locate(parsed, item);
			const entry = new vscode.Diagnostic(new vscode.Range(document.positionAt(range.start), document.positionAt(range.end)), item.text, item.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
			entry.source = 'momc';
			return entry;
		});
		collection.set(uri, diagnostics);
		editors.get(uri.toString())?.session.showDiagnostics(result.items);
		const errors = result.items.filter(item => item.severity === 'error').length;
		const warnings = result.items.length - errors;
		if (errors === 0 && result.code === 0) {
			void vscode.window.showInformationMessage(warnings === 0 ? 'The model compiles with no messages.' : `The model compiles with ${warnings} warning${warnings === 1 ? '' : 's'}; they are in Problems.`);
		} else {
			void vscode.window.showWarningMessage(`momc reports ${errors} error${errors === 1 ? '' : 's'} and ${warnings} warning${warnings === 1 ? '' : 's'}; they are in Problems.`);
		}
	});
}

/** What the page asked for with a toolbar button. */
function fromPage(context, uri, command, version) {
	switch (command) {
		case 'validate':
			return validate(context, uri);
		case 'addVersion':
			return addVersion(context, uri);
		case 'setCurrentVersion':
			return setCurrentVersion(context, uri);
		case 'compareVersions':
			return compareVersions(context, uri);
		case 'generateSubclasses':
			return generateSubclasses(context, uri);
		case 'switchVersion':
			return switchVersion(context, uri, version);
		default:
			return undefined;
	}
}

/** A line per place that still uses the old name, in an output channel the editor links from. */
async function showUsages(usage) {
	const { findUsages } = lib('usage');
	const notes = usage.notes ?? [];
	const uris = await vscode.workspace.findFiles('**/*.{swift,m,mm,h}', '**/{Pods,Carthage,.build,DerivedData,node_modules,.git}/**', 3000);
	const files = [];
	for (const uri of uris) {
		try {
			const stat = await vscode.workspace.fs.stat(uri);
			if (stat.size <= 1024 * 1024) {
				files.push({ path: uri.fsPath, text: await readText(uri) });
			}
		} catch {
			// a file that went away is not a usage
		}
	}
	const hits = findUsages(files, { entity: usage.kind === 'entity' ? usage.entity : usage.entity, className: usage.className, property: usage.property });
	if (hits.length === 0 && notes.length === 0) {
		return;
	}
	usageChannel ??= vscode.window.createOutputChannel('Core Data Rename');
	usageChannel.clear();
	usageChannel.appendLine(`${usage.property ?? usage.entity} was renamed to ${usage.to}. These places in Swift and Objective-C files use the old name; none was changed:`);
	for (const hit of hits) {
		usageChannel.appendLine(`${hit.path}:${hit.line}:${hit.column}: ${hit.text}`);
	}
	if (notes.length > 0) {
		usageChannel.appendLine('');
		usageChannel.appendLine('Predicates in the model that mention the old name were not changed:');
		notes.forEach(note => usageChannel.appendLine(note));
	}
	const answer = await vscode.window.showInformationMessage(`${hits.length} place${hits.length === 1 ? '' : 's'} in the code still use${hits.length === 1 ? 's' : ''} "${usage.property ?? usage.entity}".`, 'Show');
	if (answer === 'Show') {
		usageChannel.show(true);
	}
}

const clearDiagnostics = uri => collection?.delete(uri);

module.exports = { clearDiagnostics, openModel, newModel, switchVersion, addVersion, setCurrentVersion, compareVersions, generateSubclasses, validate, fromPage, showUsages, versionInfo };
