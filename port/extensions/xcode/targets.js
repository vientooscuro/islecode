'use strict';
// New Target, Duplicate, Rename and Delete Target, and New Project: the Quick Pick flows around lib/target-*.js. Every
// change of a project file goes through project-edit.js (guarded, refused outside the workspace, one Undo). New files are
// never written over existing ones.
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { TEMPLATES } = require('./lib/target-templates');
const { addTarget, nativeTargets, checkName } = require('./lib/target-new');
const { deleteTarget } = require('./lib/target-delete');
const { duplicateTarget, renameTarget } = require('./lib/target-edit');
const { newProject } = require('./lib/project-new');
const schemes = require('./lib/target-schemes');
const xcscheme = require('./lib/xcscheme');
const { load } = require('./lib/pbxproj');
const { insideWorkspace } = require('./lib/safe');
const { deletable } = require('./lib/delete-files');
const { allProjects, runEdit, announce, folders } = require('./project-edit');
const ui = require('./ui');

const SUFFIX = { unitTestXCTest: 'Tests', unitTestSwiftTesting: 'Tests', uiTest: 'UITests', framework: 'Framework', staticLibrary: 'Library', widget: 'Widget', widgetIntent: 'Widget', widgetLive: 'LiveActivity', notificationService: 'NotificationService', notificationContent: 'NotificationContent', share: 'Share', action: 'Action', intents: 'Intents', appIntents: 'AppIntents', appClip: 'Clip', watchApp: 'Watch', commandLineTool: 'Tool' };
const read = file => fs.readFile(file, 'utf8').catch(error => {
	if (error.code !== 'ENOENT') throw error;
});
const readInside = async file => {
	if (!(await insideWorkspace(file, folders()))) throw new Error(`${file} is outside the workspace folders.`);
	return read(file);
};

async function projectOf(env, element) {
	if (element?.project?.targets) {
		return element.project;
	}
	const projects = await allProjects(env);
	if (projects.length <= 1) {
		return projects[0];
	}
	return (await vscode.window.showQuickPick(projects.map(project => ({ label: project.name, project })), { title: 'Choose a Project' }))?.project;
}

async function targetOf(env, element, title) {
	const project = await projectOf(env, element);
	if (!project) {
		return undefined;
	}
	if (element?.type === 'target') {
		return { project, target: project.targets.find(target => target.id === element.target.id) };
	}
	const picked = await vscode.window.showQuickPick(nativeTargets(project).map(target => ({ label: target.name, description: target.productType.replace(/^com\.apple\.product-type\./, ''), target })), { title });
	return picked && { project, target: picked.target };
}

// Writes new files after checking each is inside the workspace and absent; the editor keeps them for rollback and Undo.
async function writeNew(ctx, files) {
	for (const file of files) {
		if (!(await insideWorkspace(file.path, folders()))) {
			throw new Error(`${file.path} is outside the workspace folders.`);
		}
		if (!('expected' in file) && (await fs.lstat(file.path).catch(() => undefined))) {
			throw new Error(`${path.basename(file.path)} already exists in ${path.basename(path.dirname(file.path))}. Nothing was written.`);
		}
		await fs.mkdir(path.dirname(file.path), { recursive: true });
		await ctx.writeExtra(file.path, file.content, 'expected' in file ? { expected: file.expected } : { create: true });
	}
}

async function newTarget(env, element) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const project = await projectOf(env, element);
	if (!project) {
		return;
	}
	const natives = nativeTargets(project);
	const template = (await vscode.window.showQuickPick(TEMPLATES.map(item => ({ label: item.label, id: item.id })), { title: 'New Target', placeHolder: 'Choose a template' }))?.id;
	const spec = TEMPLATES.find(item => item.id === template);
	if (!spec) {
		return;
	}
	let host;
	if (spec.hosts.length > 0) {
		const choices = natives.filter(target => spec.hosts.some(kind => (kind === 'application' ? target.productType.endsWith('product-type.application') : target.productType.endsWith(kind))));
		const items = [...choices.map(target => ({ label: target.name, host: target.name })), ...(spec.needsHost ? [] : [{ label: 'None', description: 'A target of its own', host: undefined }])];
		if (items.length === 0) {
			vscode.window.showErrorMessage(`${spec.label} needs an app target in ${project.name}.`);
			return;
		}
		const picked = await vscode.window.showQuickPick(items, { title: spec.label, placeHolder: spec.kind === 'test' ? 'Target to test' : 'Add to target' });
		if (!picked) {
			return;
		}
		host = picked.host;
	}
	const name = await vscode.window.showInputBox({
		title: spec.label,
		prompt: 'Target name',
		value: `${host ?? project.name}${SUFFIX[spec.id] ?? ''}`,
		validateInput: value => {
			try {
				checkName(project, value);
				return undefined;
			} catch (error) {
				return error.message;
			}
		},
	});
	if (!name) {
		return;
	}
	let planned;
	const result = await runEdit(env, project, async ctx => {
		planned = addTarget(project, spec.id, { name, host });
		const container = await schemes.forNewTarget({ project, scheme: planned.scheme, hostProduct: hostProduct(project, host), read: readInside });
		await ctx.editText(() => planned.text);
		await writeNew(ctx, [...planned.files, ...container]);
		return planned;
	}, { needsCli: false, message: value => `Added the ${spec.label} target ${name}.${value.notice ? ` ${value.notice}` : ''}` });
	if (result) {
		vscode.commands.executeCommand('rscode.xcode.refreshProjectTree');
	}
}

const hostProduct = (project, hostName) => {
	const host = hostName && project.targets.find(target => target.name === hostName);
	return host && project.objects[project.objects[host.id].productReference]?.path;
};

async function schemeFiles(project, names) {
	const files = [];
	const real = async file => (await fs.lstat(file).catch(() => undefined))?.isSymbolicLink() === false;
	const shared = path.join(project.path, 'xcshareddata', 'xcschemes');
	const user = path.join(project.path, 'xcuserdata');
	if (!(await real(project.path))) {
		return [];
	}
	// A link (a file, or a folder on the way) could lead out of the workspace: it is skipped, never followed.
	const folder = async dir => ((await real(path.dirname(dir))) && (await real(dir)) ? (await fs.readdir(dir).catch(() => [])).filter(name => name.endsWith('.xcscheme') && (!names || names.has(path.basename(name, '.xcscheme')))).map(name => path.join(dir, name)) : []);
	const plain = async list => (await Promise.all(list.map(async file => {
		const stat = await fs.lstat(file).catch(() => undefined);
		if (stat?.isFile() && (!names || stat.size <= 2 * 1024 * 1024)) return file;
	}))).filter(Boolean);
	files.push(...(await plain(await folder(shared))));
	for (const entry of (await real(user)) ? await fs.readdir(user).catch(() => []) : []) {
		if (names && entry !== require('node:os').userInfo().username + '.xcuserdatad') continue;
		const dir = path.join(user, entry);
		if (await real(dir)) {
			files.push(...(await plain(await folder(path.join(dir, 'xcschemes')))));
		}
	}
	return Promise.all(files.map(async file => ({ path: file, text: await read(file) })));
}

async function duplicate(env, element) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const choice = await targetOf(env, element, 'Duplicate Target');
	const name = choice && (await vscode.window.showInputBox({ title: 'Duplicate Target', prompt: 'Name of the copy', value: `${choice.target.name} copy`, validateInput: value => { try { checkName(choice.project, value); } catch (error) { return error.message; } } }));
	if (name) {
		await runEdit(env, choice.project, ctx => ctx.editText(() => duplicateTarget(choice.project, choice.target.id, name).text), { needsCli: false, message: `Duplicated ${choice.target.name} as ${name}. The copy shares its sources and has a bundle id ending in -copy.` });
	}
}

async function rename(env, element) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const choice = await targetOf(env, element, 'Rename Target');
	const name = choice && (await vscode.window.showInputBox({ title: 'Rename Target', prompt: 'New name', value: choice.target.name, validateInput: value => { try { checkName(choice.project, value); } catch (error) { return error.message; } } }));
	if (!name) {
		return;
	}
	await runEdit(env, choice.project, async ctx => {
		const renamed = renameTarget(choice.project, choice.target.id, name);
		await ctx.editText(() => renamed.text);
		for (const scheme of await schemeFiles(choice.project)) {
			if (scheme.text?.includes(choice.target.id)) {
				const next = xcscheme.renameTarget(scheme.text, choice.target.id, renamed.oldName, name, renamed.oldProduct ?? '', renamed.newProduct ?? '');
				if (next === scheme.text) continue;
				const moved = path.basename(scheme.path, '.xcscheme') === renamed.oldName ? path.join(path.dirname(scheme.path), `${name}.xcscheme`) : scheme.path;
				if (moved !== scheme.path) {
					await ctx.removeExtra(scheme.path, { expected: scheme.text });
				}
				await writeNew(ctx, [{ path: moved, content: next, ...(moved === scheme.path ? { expected: scheme.text } : {}) }]);
			}
		}
	}, { needsCli: false, message: `Renamed ${choice.target.name} to ${name}. Folders and files keep their names.` });
}

async function remove(env, element) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const choice = await targetOf(env, element, 'Delete Target');
	if (!choice) {
		return;
	}
	if (!(await insideWorkspace(choice.project.path, folders()))) {
		vscode.window.showErrorMessage('The project is outside the workspace folders.');
		return;
	}
	const plan = deleteTarget(choice.project, choice.target.id);
	const kept = [...choice.project.paths].filter(([id]) => !plan.removed.has(id)).map(([, file]) => file);
	const retainedRoots = choice.project.synced.filter(root => !plan.removed.has(root.id));
	const candidates = plan.files.filter(file => !retainedRoots.some(root => file.startsWith(`${root.dir}/`)));
	const { allowed, refused } = await deletable({ dir: choice.project.dir, xcodeproj: choice.project.path, candidates, kept });
	const answer = await vscode.window.showWarningMessage(`Delete ${choice.target.name} from ${choice.project.name}?`, { modal: true, detail: `The target and its references are removed from the project. Its files stay on disk; you choose next which of them go to the Trash.${refused.length > 0 ? `\n\nNot offered (${refused.length}), they are never moved: ${refused.map(item => `${path.relative(choice.project.dir, item.path) || item.path} (${item.reason})`).join('; ')}` : ''}` }, 'Delete Target');
	if (!answer) {
		return;
	}
	// Every path is listed, none preselected. Nothing is deleted without a pick, and only through the Trash.
	const picked = allowed.length === 0 ? [] : await vscode.window.showQuickPick(allowed.map(file => ({ label: path.relative(choice.project.dir, file), description: 'Move to the Trash', file })), { canPickMany: true, title: `Files of ${choice.target.name} to move to the Trash`, placeHolder: 'Press Enter with nothing checked to keep all files' });
	const chosen = (picked ?? []).map(item => item.file);
	let moving = chosen.length > 0;
	const beforeUndo = async () => {
		if (moving) throw new Error('Wait for the move to the Trash to finish.');
		for (const file of chosen) {
			if (!(await insideWorkspace(file, folders())) || !(await fs.lstat(file).catch(() => undefined))) {
				throw new Error(`Restore ${path.basename(file)} from the Trash before undoing the project edit.`);
			}
		}
	};
	const result = await runEdit(env, choice.project, async ctx => {
		await ctx.editText(() => plan.text);
		const existing = (await schemeFiles(choice.project)).filter(item => item.text !== undefined);
		for (const change of schemes.forDeletedTarget({ schemes: existing, targetId: choice.target.id, targetName: choice.target.name })) {
			const options = { expected: existing.find(item => item.path === change.path).text };
			await (change.content === undefined ? ctx.removeExtra(change.path, options) : ctx.writeExtra(change.path, change.content, options));
		}
	}, { needsCli: false, beforeUndo });
	if (!result) return;
	try {
		if (!moving) return;
		// Checked again now: the disk may have changed since the question. A failure stops the rest; there is no direct delete.
		const again = await deletable({ dir: choice.project.dir, xcodeproj: choice.project.path, candidates: chosen, kept });
		for (const file of again.allowed) {
			try {
				if (!(await insideWorkspace(file, folders()))) throw new Error('The path is outside the workspace.');
				await vscode.workspace.fs.delete(vscode.Uri.file(file), { recursive: true, useTrash: true });
			} catch (error) {
				vscode.window.showErrorMessage(`${path.basename(file)} was not moved to the Trash (${error.message}). Nothing else was deleted; the files stay on disk.`);
				return;
			}
		}
	} finally {
		moving = false;
		const detail = chosen.length ? ' Restore any files moved to the Trash before undoing.' : '';
		announce(env, `Deleted ${choice.target.name}.${detail}`, result.undoId);
	}
}

async function createProject(env) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const kinds = [['iosAppSwiftUI', 'iOS App (SwiftUI)'], ['iosAppUIKit', 'iOS App (UIKit)'], ['macApp', 'macOS App (SwiftUI)'], ['framework', 'Framework'], ['commandLineTool', 'Command Line Tool (macOS)']];
	const kind = await vscode.window.showQuickPick(kinds.map(([id, label]) => ({ id, label })), { title: 'New Project', placeHolder: 'Choose a template' });
	const name = kind && (await vscode.window.showInputBox({ title: 'New Project', prompt: 'Project name', validateInput: value => (/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(value) ? undefined : 'Letters, digits, dots, dashes and underscores; start with a letter.') }));
	const organization = name && (await vscode.window.showInputBox({ title: 'New Project', prompt: 'Organization identifier, like com.example', value: 'com.example', validateInput: value => (/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/.test(value) ? undefined : 'Use letters, digits, dashes and dots.') }));
	if (!organization) {
		return;
	}
	// In a window with no folder the user chooses the parent; that choice is the only place written to.
	let roots = folders();
	let parent = roots.length === 1 ? roots[0] : undefined;
	if (roots.length === 0) {
		parent = (await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'Create Here', title: 'Folder for the New Project' }))?.[0]?.fsPath;
		roots = parent ? [parent] : [];
	} else if (!parent) {
		parent = (await vscode.window.showQuickPick(roots.map(root => ({ label: path.basename(root), description: root, root })), { title: 'Create In' }))?.root;
	}
	if (!parent) {
		return;
	}
	const folder = path.join(parent, name);
	if (await fs.lstat(folder).then(() => true, () => false)) {
		vscode.window.showErrorMessage(`${name} already exists in ${parent}. Choose another name.`);
		return;
	}
	try {
		const openFolder = env.containers.length === 0;
		const made = newProject({ name, template: kind.id, organization, projectFolder: folder });
		await fs.mkdir(folder);
		const files = [{ path: path.join(made.xcodeproj, 'project.pbxproj'), content: made.text }, ...made.files];
		const container = await schemes.forNewTarget({ project: load(made.text, made.xcodeproj), scheme: made.scheme, hostProduct: undefined, read });
		for (const file of [...files, ...container]) {
			if (!(await insideWorkspace(file.path, roots))) {
				throw new Error(`${file.path} is outside the folder chosen for the project.`);
			}
			await fs.mkdir(path.dirname(file.path), { recursive: true });
			await fs.writeFile(file.path, file.content, { flag: 'wx' });
		}
		if (openFolder) {
			// The extension activates for a folder that holds a project: open it.
			await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder));
			return;
		}
		await env.refreshProjects();
		vscode.window.showInformationMessage(`Created ${name}. Choose its scheme and a destination in the run bar.`);
	} catch (error) {
		vscode.window.showErrorMessage(`The project was not created: ${error.message}`);
	}
}

function register(env) {
	const commands = { newTarget, duplicateTarget: duplicate, renameTarget: rename, deleteTarget: remove };
	return Object.entries(commands).map(([name, handler]) => vscode.commands.registerCommand(`rscode.xcode.${name}`, (...args) => handler(env, args[0])));
}

module.exports = { register, schemeFiles, createProject };
