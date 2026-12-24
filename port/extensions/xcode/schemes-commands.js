'use strict';
// Edit Scheme, New Scheme and Manage Schemes: two sheets over the window, manage-schemes.js and ../schemes/scheme-editor.js.
// A scheme is a small XML file; each change replaces whole elements and leaves the rest of the file alone.
const path = require('node:path');
const vscode = require('vscode');
const { folders } = require('./project-edit');
const manage = require('./manage-schemes');
const ui = require('./ui');

const PLANS = '**/{Pods,.build,DerivedData,node_modules}/**';

async function testPlans(owner) {
	const base = path.dirname(owner);
	const found = await vscode.workspace.findFiles('**/*.xctestplan', PLANS, 50);
	return found.map(file => ({ label: path.basename(file.fsPath, '.xctestplan'), value: 'container:' + path.relative(base, file.fsPath) }));
}

/** Opens the editor of one scheme file. `owner` is the project or workspace that holds it. */
async function openEditor(env, { name, owner, file }) {
	const { localProjects, launchConfiguration } = require('./lib/scheme-picker');
	const current = require('./lib/picker').stillCurrent(env);
	const text = await require('./lib/scheme-list').readInside(file, folders());
	if (text === undefined) throw new Error('The scheme file is gone. Open Manage Schemes again.');
	const kind = owner.endsWith('.xcworkspace') ? 'workspace' : 'project';
	const projects = await localProjects(env, current, [{ kind, path: owner }]);
	const holder = projects.find(project => project.path === owner) ?? { path: owner };
	const plans = await testPlans(owner);
	if (!current()) return;
	const row = { name, owner, file, shared: file.includes('/xcshareddata/') };
	const adapter = require('./lib/edit-xcode').editor(name, holder, { path: file, text }, projects, manage.ref, async (next, expected) => {
		if (!current()) throw new Error('The Xcode project changed. Reopen Edit Scheme.');
		await manage.write(row.file, next, expected);
		if (!current() || ui.currentSelection(env).scheme !== name) return;
		const configuration = launchConfiguration(next);
		const product = env.productContainer === env.container.path && env.schemeProducts?.get(name);
		if (product) product.configuration = configuration;
		if (env.launch?.path === env.container.path && env.launch.scheme === name) env.launch.configuration = configuration;
		ui.refreshToolbar(env);
		env.destinationChanged?.fire();
	}, plans);
	const container = env.container?.path === owner || kind === 'project' && env.container ? env.container : { kind, path: owner };
	adapter.sheet = {
		shared: row.shared,
		async share(value) {
			await manage.setShared(row, value);
			row.shared = value;
			row.file = path.join(value ? require('./lib/scheme-list').sharedDir(owner) : require('./lib/scheme-list').userDir(owner), name + '.xcscheme');
		},
		async duplicate() {
			const taken = new Set((await manage.rowsOf(env, container)).map(item => item.name));
			const copy = await manage.duplicate(row, taken);
			await openEditor(env, { name: copy, owner, file: path.join(path.dirname(row.file), copy + '.xcscheme') });
		},
		manage: () => manage.open(env, { container, focus: name }),
	};
	return require('../schemes/scheme-editor').open(env, adapter);
}

async function editScheme(env, element) {
	if (!await ui.requireTrust()) return;
	const name = element?.scheme ?? ui.currentSelection(env).scheme;
	if (!env.container || !name || typeof name !== 'string') {
		return vscode.window.showInformationMessage('Select a scheme to edit.');
	}
	const current = require('./lib/picker').stillCurrent(env);
	const source = await require('./lib/scheme-picker').sourcesFor(env, [name], current);
	if (!current()) return;
	const { owner, file } = source.files.get(name) ?? {};
	// An automatic scheme has no file, and two projects may have one of the same name: the list tells them apart.
	if (!file) return manage.open(env, { focus: name });
	return openEditor(env, { name, owner: owner.path, file: file.path });
}

async function manageSchemes(env, element, compose) {
	if (!await ui.requireTrust()) return;
	const project = element?.project?.targets ? { kind: 'project', path: element.project.path, name: element.project.name } : undefined;
	return manage.open(env, { ...(project && { container: project }), focus: element?.scheme, compose });
}

function register(env) {
	const commands = { newScheme: (env, element) => manageSchemes(env, element, true), manageSchemes, editScheme };
	return Object.entries(commands).map(([name, handler]) => vscode.commands.registerCommand(`rscode.xcode.${name}`, (...args) => handler(env, args[0])));
}

module.exports = { register, openEditor };
