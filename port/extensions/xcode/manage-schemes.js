'use strict';
// Manage Schemes, a sheet over the window as in Xcode: which schemes the menu shows, which the project shares, and the
// way to make, copy, edit and delete one. The page gets names and flags, and sends back the row it means. Paths, the
// texts read and every check stay here.
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const xcscheme = require('./lib/xcscheme');
const plist = require('./lib/xmlplist');
const lists = require('./lib/scheme-list');
const { nativeTargets } = require('./lib/target-new');
const { insideWorkspace } = require('./lib/safe');
const { folders, writeAtomic } = require('./project-edit');
const { projects: cacheOf } = require('./tree');

const SAFE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} _.()+&-]{0,99}$/u;
const TESTS = /bundle\.(unit-test|ui-testing)$/;
const AUTOCREATE = 'IDEWorkspaceSharedSettings_AutocreateContextsIfNeeded';
const PODS = /\/Pods\//;

const fileOf = (owner, name, shared) => path.join((shared ? lists.sharedDir : lists.userDir)(owner), name + '.xcscheme');
const keyOf = (name, shared) => name + '.xcscheme' + (shared ? '_^#shared#^_' : '');
const productOf = (project, target) => project.objects[project.objects[target.id].productReference]?.path ?? target.name;
const ref = (project, target) => ({ id: target.id, name: target.name, product: productOf(project, target) });

async function check(file, expected) {
	if (!(await insideWorkspace(file, folders()))) {
		throw new Error(`${file} is outside the workspace folders.`);
	}
	if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.fsPath === file)) {
		throw new Error('The scheme has unsaved changes.');
	}
	if (expected !== undefined && (await fs.readFile(file, 'utf8')) !== expected) {
		throw new Error('The scheme changed on disk. Open Manage Schemes again.');
	}
}

async function write(file, content, expected) {
	await check(file, expected);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await writeAtomic(file, content, { create: expected === undefined });
}

async function remove(file, expected) {
	await check(file, expected);
	await fs.rm(file);
}

/** Changes a property list in place, making it when `change` needs one. */
async function editPlist(file, change) {
	await check(file);
	const text = await lists.readInside(file, folders());
	const doc = text ? plist.parse(text) : { root: { t: 'dict', entries: [] } };
	change(doc.root);
	const next = plist.serialize(doc);
	if (next !== text) await write(file, next, text);
}

/** Runs `change(states, name => key)` on the user's scheme states of a project or workspace. */
function editStates(owner, change) {
	return editPlist(lists.managementFile(owner), root => {
		let states = plist.dictGet(root, 'SchemeUserState');
		if (states?.t !== 'dict') {
			states = { t: 'dict', entries: [] };
			plist.dictSet(root, 'SchemeUserState', states);
		}
		change(states, name => states.entries.find(([key]) => lists.FILE.exec(key)?.[1] === name));
	});
}

function setShown(row, value) {
	return editStates(row.owner, (states, find) => {
		let entry = find(row.name);
		if (!entry) states.entries.push(entry = [keyOf(row.name, row.shared), { t: 'dict', entries: [] }]);
		if (entry[1].t !== 'dict') entry[1] = { t: 'dict', entries: [] };
		// Xcode writes only the schemes it hides.
		if (value) plist.dictRemove(entry[1], 'isShown');
		else plist.dictSet(entry[1], 'isShown', { t: 'false' });
	});
}

async function renameState(owner, name, shared) {
	if (!await lists.readInside(lists.managementFile(owner), folders())) return;
	return editStates(owner, (_, find) => {
		const entry = find(name);
		if (entry) entry[0] = keyOf(name, shared);
	});
}

const settingsFile = container => path.join(container.kind === 'project' ? path.join(container.path, 'project.xcworkspace') : container.path, 'xcshareddata', 'WorkspaceSettings.xcsettings');

async function autocreates(container) {
	try {
		const text = await lists.readInside(settingsFile(container), folders());
		return !text || plist.dictGet(plist.parse(text).root, AUTOCREATE)?.t !== 'false';
	} catch {
		return true;
	}
}

const setAutocreate = (container, value) => editPlist(settingsFile(container), root => (
	value ? plist.dictRemove(root, AUTOCREATE) : plist.dictSet(root, AUTOCREATE, { t: 'false' })
));

function schemeFor(project, target) {
	const test = TESTS.test(target.productType);
	return xcscheme.create({
		container: path.basename(project.path), targets: [ref(project, target)], testTargets: test ? [ref(project, target)] : [],
		runnable: /application|tool/.test(target.productType),
	});
}

/** Every scheme of a workspace or project: { name, owner, container, shared, shown, file, target, project }. */
async function rowsOf(env, container) {
	const roots = folders();
	const owners = await lists.readOwners(container, roots);
	const rows = [];
	for (const owner of owners) {
		const kind = owner.path.endsWith('.xcworkspace') ? 'workspace' : 'project';
		const label = `${path.basename(owner.path, path.extname(owner.path))} ${kind}`;
		const { project } = kind === 'project' && await insideWorkspace(path.join(owner.path, 'project.pbxproj'), roots) ? await cacheOf(env).get(owner.path) : {};
		const add = (name, shared, extra) => rows.push({ name, owner: owner.path, container: label, shared, shown: !owner.states.get(name)?.hidden, order: owner.states.get(name)?.order, project, ...extra });
		for (const name of owner.shared) add(name, true, { file: fileOf(owner.path, name, true) });
		for (const name of owner.user) add(name, false, { file: fileOf(owner.path, name, false) });
		if (project && !PODS.test(owner.path)) for (const target of lists.autocreated(owner, project)) add(target.name, false, { target });
	}
	const known = new Set(rows.map(row => row.name));
	for (const name of lists.cached(env, container)?.schemes ?? []) {
		if (!known.has(name)) rows.push({ name, container: 'package', shared: false, shown: true, fixed: true });
	}
	const rank = row => (row.shown ? 0 : 1e6) + (Number.isFinite(row.order) ? row.order : 1e5);
	return rows.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** The file of a row. Xcode writes the one of an automatic scheme when it is first changed, and so does this. */
async function materialize(row) {
	if (row.file) return row.file;
	const file = fileOf(row.owner, row.name, false);
	await write(file, schemeFor(row.project, row.target));
	await renameState(row.owner, row.name, false);
	return row.file = file;
}

async function setShared(row, shared) {
	const from = await materialize(row);
	const to = fileOf(row.owner, row.name, shared);
	if (from === to) return to;
	const text = await fs.readFile(from, 'utf8');
	await check(from, text);
	await write(to, text);
	try {
		await remove(from, text);
	} catch (error) {
		await remove(to, text);
		throw error;
	}
	await renameState(row.owner, row.name, shared);
	return to;
}

async function duplicate(row, taken) {
	const text = await fs.readFile(await materialize(row), 'utf8');
	let name = 'Copy of ' + row.name;
	for (let count = 2; taken.has(name); count++) name = `Copy of ${row.name} ${count}`;
	await write(fileOf(row.owner, name, row.shared), text);
	return name;
}

function newTargets(rows) {
	const seen = new Map();
	for (const { project } of rows) if (project && !PODS.test(project.path)) seen.set(project.path, project);
	return [...seen.values()].flatMap(project => nativeTargets(project).map(target => ({ project, target })));
}

function checkName(name, taken) {
	if (typeof name !== 'string' || !SAFE_NAME.test(name)) throw new Error('Use letters, digits, spaces, dots, dashes and underscores in the name.');
	if (taken.has(name)) throw new Error(`The scheme ${name} already exists.`);
}

let opened;

/** `focus` is the scheme to select, `compose` opens New Scheme over the list. */
async function open(env, { container = env.container, focus, compose = false } = {}) {
	if (!container) return vscode.window.showInformationMessage('Open an Xcode project to manage its schemes.');
	if (opened) opened.dispose();
	const { page, makeNonce } = require('./lib/webview-page');
	const assets = vscode.Uri.joinPath(vscode.Uri.file(__dirname), 'webview');
	const panel = opened = vscode.window.createWebviewPanel('rscode.schemeManager', `Manage Schemes · ${container.name ?? path.basename(container.path)}`, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [assets] });
	const { webview } = panel;
	let rows = [], targets = [], busy = false;
	async function load(select) {
		rows = await rowsOf(env, container);
		// A project without a scheme still has targets to make one for.
		const projects = await require('./project-edit').allProjects({ containers: [container], projects: cacheOf(env) });
		targets = newTargets([...rows, ...projects.map(project => ({ project }))]);
		await webview.postMessage({
			type: 'load', select, compose, autocreate: await autocreates(container),
			rows: rows.map(({ name, container, shared, shown, fixed }) => ({ name, container, shared, shown, fixed: !!fixed })),
			targets: targets.map(({ project, target }) => ({ name: target.name, project: project.name })),
		});
		compose = false;
	}
	const actions = {
		show: (row, { value }) => setShown(row, value === true),
		share: async (row, { value }) => void await setShared(row, value === true),
		duplicate: row => duplicate(row, new Set(rows.map(item => item.name))),
		async delete(row) {
			const confirm = 'Delete Scheme';
			const detail = 'The scheme file is removed. Targets are not touched.';
			if (await vscode.window.showWarningMessage(`Delete the scheme ${row.name}?`, { modal: true, detail }, confirm) !== confirm) return;
			await remove(row.file, await fs.readFile(row.file, 'utf8'));
		},
		async edit(row) {
			const file = await materialize(row);
			await require('./schemes-commands').openEditor(env, { name: row.name, owner: row.owner, file });
			panel.dispose();
		},
	};
	const receive = async message => {
		if (message?.type === 'ready') return load(focus);
		if (message?.type === 'close') return panel.dispose();
		if (busy) return;
		busy = true;
		try {
			if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to change its schemes.');
			let select;
			const row = rows[message.row];
			if (message.type === 'autocreate') {
				await setAutocreate(container, message.value === true);
			} else if (message.type === 'autocreateNow') {
				const taken = new Set(rows.map(item => item.name));
				for (const { project, target } of targets) {
					if (TESTS.test(target.productType) || taken.has(target.name)) continue;
					checkName(target.name, taken);
					taken.add(target.name);
					await write(fileOf(project.path, target.name, false), schemeFor(project, target));
				}
			} else if (message.type === 'create') {
				const { project, target } = targets[message.target] ?? {};
				if (!target) throw new Error('Choose a target.');
				const name = typeof message.name === 'string' ? message.name.trim() : '';
				checkName(name, new Set(rows.map(item => item.name)));
				await write(fileOf(project.path, name, message.shared === true), schemeFor(project, target));
				select = name;
			} else if (row && !row.fixed && Object.hasOwn(actions, message.type)) {
				if (message.type === 'delete' && !row.file) return;
				select = await actions[message.type](row, message) ?? row.name;
				if (message.type === 'edit') return;
			} else {
				return;
			}
			await load(select);
			env.refreshTree?.();
		} catch (error) {
			await load().catch(() => {});
			await webview.postMessage({ type: 'error', text: error.message });
		} finally {
			busy = false;
		}
	};
	const messages = webview.onDidReceiveMessage(receive);
	panel.onDidDispose(() => {
		messages.dispose();
		if (opened === panel) opened = undefined;
	});
	const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(assets, file)).toString();
	webview.html = page({ title: 'Manage Schemes', nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('schemes.js'), styleUri: uri('schemes.css') });
}

module.exports = { open, write, ref, rowsOf, setShown, setShared, duplicate, autocreates, setAutocreate };
