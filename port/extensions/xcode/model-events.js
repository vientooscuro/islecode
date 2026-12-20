'use strict';
// Core Data models in the workbench: a `.xcdatamodeld` folder is one unit. A new folder, a new version, a changed
// `.xccurrentversion`, a rename or a delete inside it updates the project's version group. A synchronized folder needs
// nothing. The setting rscode.xcode.projectFiles decides between asking and going ahead, as for other files.
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const versioned = require('./lib/pbxversioned');
const { candidates } = require('./lib/lookup');
const { renameReference } = require('./lib/pbxrename');
const xmlplist = require('./lib/xmlplist');
const { absolutePath, insideWorkspace } = require('./lib/safe');
const { allProjects, runEdit, folders } = require('./project-edit');
const { chooseTargets } = require('./files');

const posix = path.posix;
const MODEL = /^(.*\/[^/]+\.xcdatamodeld)(\/|$)/;
const mode = () => vscode.workspace.getConfiguration('rscode.xcode').get('projectFiles') ?? 'ask';

/** The model folders (one each) that a list of paths lies in or is. */
function modelFolders(files) {
	return [...new Set(files.map(file => MODEL.exec(file)?.[1]).filter(Boolean))];
}

// The versions on disk and the one `.xccurrentversion` names. A link is never followed.
async function readModel(folder) {
	const info = await fs.lstat(folder).catch(() => undefined);
	if (!info?.isDirectory() || info.isSymbolicLink()) {
		return undefined;
	}
	const versions = [];
	for (const name of (await fs.readdir(folder)).sort()) {
		const entry = await fs.lstat(posix.join(folder, name)).catch(() => undefined);
		if (name.endsWith('.xcdatamodel') && entry?.isDirectory() && !entry.isSymbolicLink()) {
			versions.push(name);
		}
	}
	let current;
	try {
		const text = await fs.readFile(posix.join(folder, '.xccurrentversion'), 'utf8');
		current = xmlplist.toJs(xmlplist.parse(text).root)._XCCurrentVersionName;
	} catch {}
	return { versions, current: typeof current === 'string' ? current : undefined };
}

async function approved(text, action) {
	if (mode() === 'always') {
		return true;
	}
	return (await vscode.window.showInformationMessage(text, action, 'Not Now')) === action;
}

async function sync(env, folder, projects, { renamedFrom } = {}) {
	if (mode() === 'never' || !(await insideWorkspace(folder, folders()))) {
		return;
	}
	const name = posix.basename(folder);
	const model = await readModel(folder);
	for (const project of projects) {
		const loc = project.locate(renamedFrom ?? folder);
		if (loc?.kind === 'synced') {
			continue;
		}
		if (renamedFrom && loc?.kind === 'classic' && model) {
			if (posix.dirname(renamedFrom) !== posix.dirname(folder)) {
				vscode.window.showWarningMessage(`${posix.basename(renamedFrom)} moved to another folder. Update the project in Xcode.`);
			} else if (await approved(`Update the Xcode project ${project.name} for ${name}?`, 'Update Project')) {
				await runEdit(env, project, ctx => ctx.editText(() => renameReference(project, loc.ref.id, name)), { needsCli: false, message: `Renamed ${posix.basename(renamedFrom)} to ${name} in ${project.name}.` });
			}
			continue;
		}
		if (loc?.kind === 'classic' && project.objects[loc.ref.id]?.isa === 'XCVersionGroup') {
			if (!model) {
				if (await approved(`Remove ${name} from the Xcode project ${project.name}?`, 'Remove Reference')) {
					await runEdit(env, project, ctx => ctx.editText(() => versioned.removeModel(project, loc.ref.id).text), { needsCli: false, message: `Removed ${name} from ${project.name}.` });
				}
			} else if (model.versions.length > 0) {
				const next = versioned.reconcile(project, loc.ref.id, model);
				if (next.changed && (await approved(`Update the versions of ${name} in the Xcode project ${project.name}?`, 'Update Project'))) {
					await runEdit(env, project, ctx => ctx.editText(() => next.text), { needsCli: false, message: `Updated the versions of ${name} in ${project.name}.` });
				}
			}
		}
	}
	const [hit] = model && model.versions.length > 0 ? candidates(projects, folder).filter(entry => entry.kind === 'new') : [];
	if (hit && (await approved(`Add ${name} to the Xcode project ${hit.project.name}?`, 'Add to Target...'))) {
		const names = await chooseTargets(hit.project, folder, `Add ${name} to Targets`);
		const ids = (names ?? []).map(target => hit.project.targets.find(entry => entry.name === target)?.id).filter(Boolean);
		if (ids.length > 0) {
			await runEdit(env, hit.project, ctx => ctx.editText(() => versioned.addModel(hit.project, { folder, versions: model.versions, current: model.versions.includes(model.current) ? model.current : model.versions[0], targetIds: ids }).text), { needsCli: false, message: `Added ${name} to ${names.join(', ')}.` });
		}
	}
}

function register(env) {
	const handle = work => async event => {
		if (!vscode.workspace.isTrusted) {
			return;
		}
		try {
			await work(event);
		} catch (error) {
			vscode.window.showErrorMessage(`The Xcode project was not updated: ${error.message}`);
		}
	};
	const paths = uris => uris.map(uri => absolutePath(uri.fsPath)).filter(Boolean);
	const each = async list => {
		const units = modelFolders(list);
		if (units.length === 0) {
			return;
		}
		const projects = await allProjects(env);
		for (const unit of units) {
			await sync(env, unit, projects);
		}
	};
	return [
		vscode.workspace.onDidCreateFiles(handle(event => each(paths(event.files)))),
		vscode.workspace.onDidDeleteFiles(handle(event => each(paths(event.files)))),
		vscode.workspace.onDidRenameFiles(handle(async event => {
			const projects = await allProjects(env);
			for (const { oldUri, newUri } of event.files) {
				const from = absolutePath(oldUri.fsPath);
				const to = absolutePath(newUri.fsPath);
				if (from?.endsWith('.xcdatamodeld') && to?.endsWith('.xcdatamodeld')) {
					await sync(env, to, projects, { renamedFrom: from });
				} else {
					await each([from, to].filter(file => file && MODEL.test(file)));
				}
			}
		})),
	];
}

module.exports = { register, modelFolders, readModel };
