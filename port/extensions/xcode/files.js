'use strict';
// The file commands of an Xcode project work from the Explorer (a Uri, or the selection)
// and from the Xcode Project view (an element).
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const plans = require('./lib/file-plans');
const { candidates } = require('./lib/lookup');
const { pathOf } = require('./lib/tree-data');
const { absolutePath, insideWorkspace } = require('./lib/safe');
const { productTypeLabel } = require('./lib/pbxproj');
const { activeFile } = require('./tree');
const { allProjects, runEdit, undoLast, folders } = require('./project-edit');
const ui = require('./ui');

const posix = path.posix;

const TEMPLATES = [
	{ label: 'Swift File', extension: '.swift', content: () => 'import Foundation\n\n' },
	{ label: 'Objective-C Class', pair: true },
	{ label: 'Header File', extension: '.h', content: () => '#pragma once\n\n' },
	{ label: 'C File', extension: '.c', content: () => '\n' },
	{ label: 'C++ File', extension: '.cpp', content: () => '\n' },
	{ label: 'Empty File', extension: '', content: () => '' },
];

const OBJC = {
	'.h': name => `#import <Foundation/Foundation.h>\n\n@interface ${name} : NSObject\n\n@end\n`,
	'.m': name => `#import "${name}.h"\n\n@implementation ${name}\n\n@end\n`,
};

/** Absolute paths from what a command gets: a Uri or tree element, and the Explorer's multi-selection. */
function pathsFrom(args) {
	const [first, second] = args;
	const list = Array.isArray(second) && second.length > 0 ? second : [first];
	const out = list.map(item => absolutePath(item?.fsPath ?? pathOf(item))).filter(Boolean);
	return [...new Set(out)];
}

async function ensureInside(file) {
	if (await insideWorkspace(file, folders())) {
		return true;
	}
	vscode.window.showErrorMessage(`${posix.basename(file)} is outside the workspace folders, so the project is not edited for it.`);
	return false;
}

const named = file => posix.basename(file);

async function chooseTargets(project, file, title) {
	const eligible = plans.eligibleTargets(project, file).filter(target => !target.member);
	if (eligible.length === 0) {
		return [];
	}
	const suggested = new Set(plans.suggestTargets(project, file));
	const types = new Map(project.targets.map(target => [target.name, productTypeLabel(target.productType)]));
	const items = eligible.map(target => ({ label: target.name, description: types.get(target.name), picked: suggested.has(target.name) }));
	const picked = await vscode.window.showQuickPick(items, { canPickMany: true, title, placeHolder: 'Targets that build the file' });
	return picked?.map(item => item.label);
}

async function projectFor(env, file) {
	const [first] = candidates(await allProjects(env), file);
	return first;
}

async function newFile(env, ...args) {
	if (!(await ui.requireTrust())) {
		return;
	}
	let dir = pathsFrom(args)[0] ?? absolutePath(vscode.window.activeTextEditor?.document.uri.fsPath) ?? folders()[0];
	if (dir && !(await fs.stat(dir).then(stat => stat.isDirectory(), () => false))) {
		dir = posix.dirname(dir);
	}
	if (!dir || !(await ensureInside(posix.join(dir, 'x')))) {
		return;
	}
	const template = await vscode.window.showQuickPick(TEMPLATES, { title: 'New File' });
	if (!template) {
		return;
	}
	const typed = await vscode.window.showInputBox({
		title: template.label,
		prompt: template.pair ? 'Class name' : 'File name',
		validateInput: value => (/^[^/\0]+$/.test(value) && value !== '.' && value !== '..' ? undefined : 'Enter a name without a slash.'),
	});
	if (!typed) {
		return;
	}
	const base = template.pair || !template.extension || typed.endsWith(template.extension) ? typed : typed + template.extension;
	const files = template.pair ? ['.h', '.m'].map(extension => ({ file: posix.join(dir, typed + extension), content: OBJC[extension](typed) })) : [{ file: posix.join(dir, base), content: template.content() }];
	for (const { file, content } of files) {
		if (await fs.lstat(file).then(() => true, () => false)) {
			vscode.window.showErrorMessage(`${named(file)} already exists.`);
			return;
		}
	}
	for (const { file, content } of files) {
		await fs.writeFile(file, content, { flag: 'wx' });
	}
	await vscode.window.showTextDocument(vscode.Uri.file(files[files.length - 1].file));
	await offerToAdd(env, files.map(entry => entry.file));
}

/** After a file is created by a command: add it to the targets the user picks, unless a synchronized folder holds it. */
async function offerToAdd(env, files) {
	const hit = (await projectFor(env, files[0]));
	if (hit?.kind !== 'new') {
		return;
	}
	const names = await chooseTargets(hit.project, files[0], `Add ${files.map(named).join(', ')} to Targets`);
	if (!names || names.length === 0) {
		return;
	}
	await runEdit(env, hit.project, ctx => plans.addFiles(ctx, files, names), { message: `Added ${files.map(named).join(', ')} to ${names.join(', ')}.` });
}

async function addFilesToTarget(env, ...args) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const files = pathsFrom(args);
	for (const file of files) {
		if (!(await ensureInside(file))) {
			return;
		}
	}
	const hit = files.length > 0 ? await projectFor(env, files[0]) : undefined;
	if (!hit) {
		vscode.window.showInformationMessage('No Xcode project holds the folder of this file.');
		return;
	}
	const inProject = files.filter(file => candidates([hit.project], file).length > 0);
	const names = await chooseTargets(hit.project, inProject[0], `Add ${inProject.length} File${inProject.length === 1 ? '' : 's'} to Targets`);
	if (!names || names.length === 0) {
		return;
	}
	await runEdit(env, hit.project, ctx => plans.addFiles(ctx, inProject, names), {
		message: value => [`Added ${inProject.map(named).join(', ')} to ${names.join(', ')}.`, ...value.notes].join(' '),
	});
}

async function targetMembership(env, ...args) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const [file] = pathsFrom(args);
	if (!file || !(await ensureInside(file))) {
		return;
	}
	const hit = (await projectFor(env, file));
	const eligible = hit ? plans.eligibleTargets(hit.project, file) : [];
	if (!hit || hit.kind !== 'known' || eligible.length === 0) {
		vscode.window.showInformationMessage(`${named(file)} is not part of an Xcode project. Use Add Files to Target.`);
		return;
	}
	const picked = await vscode.window.showQuickPick(eligible.map(target => ({ label: target.name, picked: target.member })), { canPickMany: true, title: `Target Membership of ${named(file)}`, placeHolder: 'Targets that build the file' });
	if (!picked) {
		return;
	}
	const names = picked.map(item => item.label);
	if (names.length === 0 && hit.loc.kind === 'classic') {
		const remove = 'Remove Reference';
		if ((await vscode.window.showWarningMessage(`${named(file)} has no target left. The project would not keep the file, so its reference is removed too. The file stays on disk.`, { modal: true }, remove)) !== remove) {
			return;
		}
	}
	await runEdit(env, hit.project, ctx => plans.setMembership(ctx, file, names), { message: names.length > 0 ? `${named(file)} is built by ${names.join(', ')}.` : `Removed the reference to ${named(file)}.` });
}

async function moveToGroup(env, item) {
	if (!(await ui.requireTrust())) return;
	// A named Xcode group can have no path of its own. Always use the selected node's
	// project and UUID instead of looking up another reference to the same directory.
	let project;
	let id;
	if (item?.type === 'node') {
		project = (await allProjects(env)).find(entry => entry.path === item.project?.path);
		if (!project || project.text !== item.project.text) {
			vscode.window.showWarningMessage('The project has changed. Select the item again.');
			return;
		}
		id = item.node?.id;
	} else {
		const file = item ? absolutePath(item.fsPath) : activeFile();
		if (!file || (item?.scheme && item.scheme !== 'file') || !(await ensureInside(file))) return;
		const hits = candidates(await allProjects(env), file).filter(hit => hit.kind === 'known');
		let hit = hits[0];
		if (hits.length > 1) {
			const choices = hits.map(entry => ({ label: entry.project.name, description: entry.project.path, entry }));
			const picked = await vscode.window.showQuickPick(choices, { title: `Move ${named(file)} in Project` });
			if (!picked) return;
			hit = picked.entry;
		}
		project = hit?.project;
		id = plans.referenceId(project, hit?.loc);
	}
	if (!id || !project?.paths.get(id)) {
		vscode.window.showInformationMessage('Select a unique file reference or group in Xcode Project. Files inside synchronized folders follow the folder on disk.');
		return;
	}
	if (!(await ensureInside(project.paths.get(id)))) return;
	const choices = plans.destinations(project, id);
	if (!choices.length) {
		vscode.window.showInformationMessage('There is no other project group that can contain this item.');
		return;
	}
	const name = project.node(id).name;
	const picked = await vscode.window.showQuickPick(choices, { title: `Move ${name} to Group`, placeHolder: 'Choose a group. Files stay in place on disk.', matchOnDescription: true });
	if (!picked || !choices.some(choice => choice.id === picked.id) || !(await ensureInside(project.paths.get(picked.id)))) return;
	const done = await runEdit(env, project, ctx => plans.moveToGroup(ctx, id, picked.id), { message: `Moved ${name} to ${picked.label} in ${project.name}.` });
	if (done) await vscode.commands.executeCommand('rscode.xcode.refreshProjectTree');
}

async function removeReference(env, ...args) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const [file] = pathsFrom(args);
	if (!file || !(await ensureInside(file))) {
		return;
	}
	const hit = await projectFor(env, file);
	if (hit?.kind !== 'known') {
		vscode.window.showInformationMessage(`${named(file)} is not referenced by an Xcode project.`);
		return;
	}
	const remove = 'Remove Reference';
	if ((await vscode.window.showWarningMessage(`Remove the reference to ${named(file)} from ${hit.project.name}? The file stays on disk.`, { modal: true }, remove)) !== remove) {
		return;
	}
	await runEdit(env, hit.project, ctx => plans.removeReference(ctx, file), { message: `Removed the reference to ${named(file)}.` });
}

async function renameFile(env, ...args) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const [from] = pathsFrom(args);
	if (!from || !(await ensureInside(from))) {
		return;
	}
	const name = await vscode.window.showInputBox({
		title: `Rename ${named(from)}`,
		value: named(from),
		valueSelection: [0, posix.basename(from, posix.extname(from)).length],
		validateInput: value => (/^[^/\0]+$/.test(value) && value !== '.' && value !== '..' ? undefined : 'Enter a name without a slash.'),
	});
	if (!name || name === named(from)) {
		return;
	}
	const to = posix.join(posix.dirname(from), name);
	if (await fs.stat(to).then(() => true, () => false)) {
		vscode.window.showErrorMessage(`${name} already exists.`);
		return;
	}
	const hit = await projectFor(env, from);
	// The project first: if it cannot be changed, nothing has moved.
	const done = hit?.kind === 'known' ? await runEdit(env, hit.project, ctx => plans.renameFile(ctx, from, to), { needsCli: false, message: `Renamed ${named(from)} to ${name} in the project.` }) : true;
	if (!done) {
		return;
	}
	const edit = new vscode.WorkspaceEdit();
	edit.renameFile(vscode.Uri.file(from), vscode.Uri.file(to));
	env.expected?.add(from);
	if (!(await vscode.workspace.applyEdit(edit))) {
		if (hit?.kind === 'known') {
			if (done.undoId) await undoLast(env, done.undoId);
		}
		vscode.window.showErrorMessage(`${named(from)} could not be renamed.`);
	}
}

async function moveToTrash(env, ...args) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const [file] = pathsFrom(args);
	if (!file || !(await ensureInside(file))) {
		return;
	}
	const move = 'Move to Trash';
	if ((await vscode.window.showWarningMessage(`Move ${named(file)} to the Trash and remove its reference from the project?`, { modal: true }, move)) !== move) {
		return;
	}
	const hit = await projectFor(env, file);
	const done = hit?.kind === 'known' ? await runEdit(env, hit.project, ctx => plans.forgetFile(ctx, file), { message: `Removed the reference to ${named(file)}.` }) : true;
	if (!done) {
		return;
	}
	env.expected?.add(file);
	try {
		await vscode.workspace.fs.delete(vscode.Uri.file(file), { recursive: true, useTrash: true });
	} catch (error) {
		if (hit?.kind === 'known') {
			if (done.undoId) await undoLast(env, done.undoId);
		}
		vscode.window.showErrorMessage(`${named(file)} could not be moved to the Trash: ${error.message}`);
	}
}

const commands = { newFile, addFilesToTarget, targetMembership, moveToGroup, removeReference, renameFile, moveToTrash, undoProjectEdit: env => undoLast(env) };

function register(env) {
	env.expected = new Set();
	return [
		...Object.entries(commands).map(([name, handler]) => vscode.commands.registerCommand(`rscode.xcode.${name}`, (...args) => handler(env, ...args))),
		...require('./file-events').register(env),
	];
}

module.exports = { register, pathsFrom, chooseTargets, projectFor, named };
