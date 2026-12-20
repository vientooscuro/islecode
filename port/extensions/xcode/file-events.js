'use strict';
// Files created, renamed or deleted in the workbench (the Explorer, drag and drop, refactorings): offer to bring the
// project along, as the setting rscode.xcode.projectFiles says. Files a command of this extension moved are skipped.
const path = require('node:path');
const vscode = require('vscode');
const plans = require('./lib/file-plans');
const { load } = require('./lib/pbxproj');
const { candidates } = require('./lib/lookup');
const { absolutePath, insideWorkspace } = require('./lib/safe');
const { allProjects, runEdit, folders } = require('./project-edit');
const { chooseTargets, named } = require('./files');

const posix = path.posix;
const OFFERED = new Set(['.swift', '.m', '.mm', '.c', '.cpp', '.h', '.hpp', '.xcassets', '.xcstrings', '.storyboard', '.xib', '.xcmappingmodel', '.xctestplan']);
const SKIPPED = /(^|\/)(Pods|Carthage|\.build|DerivedData|node_modules|\.git)\/|\.xcdatamodeld(\/|$)/;
const MAX_FILES = 200;

const mode = () => vscode.workspace.getConfiguration('rscode.xcode').get('projectFiles') ?? 'ask';

/** "always" goes ahead, "ask" asks with a way to turn the question off, "never" is filtered out earlier. */
async function approved(text, action) {
	if (mode() === 'always') {
		return true;
	}
	const stop = "Don't Ask Again";
	const choice = await vscode.window.showInformationMessage(text, action, 'Not Now', stop);
	if (choice === stop) {
		await vscode.workspace.getConfiguration('rscode.xcode').update?.('projectFiles', 'never', vscode.ConfigurationTarget?.Global ?? 1);
	}
	return choice === action;
}

async function usable(env, uris, { onlyOffered }) {
	if (mode() === 'never' || !vscode.workspace.isTrusted || uris.length > MAX_FILES) {
		return [];
	}
	const out = [];
	for (const uri of uris) {
		const file = absolutePath(uri.fsPath);
		if (file && !SKIPPED.test(file) && (!onlyOffered || OFFERED.has(posix.extname(file).toLowerCase())) && !env.expected.delete(file) && (await insideWorkspace(file, folders()))) {
			out.push(file);
		}
	}
	return out;
}

async function created(env, files, projects) {
	const byProject = new Map();
	for (const file of files) {
		const [hit] = candidates(projects, file);
		if (hit?.kind === 'new') {
			byProject.set(hit.project, [...(byProject.get(hit.project) ?? []), file]);
		}
	}
	for (const [project, list] of byProject) {
		if (!(await approved(`Add ${list.length === 1 ? named(list[0]) : `${list.length} files`} to the Xcode project ${project.name}?`, 'Add to Target...'))) {
			continue;
		}
		let names = mode() === 'always' ? plans.suggestTargets(project, list[0]) : [];
		if (names.length === 0) {
			names = await chooseTargets(project, list[0], `Add ${list.map(named).join(', ')} to Targets`);
		}
		if (names?.length > 0) {
			await runEdit(env, project, ctx => plans.addFiles(ctx, list, names), { message: `Added ${list.map(named).join(', ')} to ${names.join(', ')}.` });
		}
	}
}

// A deleted file named by a synchronized folder's exception, or held by a classic group, leaves something to clean.
function leavesTrace(project, file) {
	const loc = project.locate(file);
	if (loc?.kind === 'synced' && loc.rel !== '') {
		const root = project.synced.find(entry => entry.id === loc.root.id);
		return [...(root?.exceptions.values() ?? [])].some(entries => [...entries].some(entry => entry === loc.rel || entry.startsWith(`${loc.rel}/`)));
	}
	return Boolean(loc);
}

async function deleted(env, files, projects) {
	const byProject = new Map();
	for (const file of files) {
		const project = projects.find(entry => leavesTrace(entry, file));
		if (project) {
			byProject.set(project, [...(byProject.get(project) ?? []), file]);
		}
	}
	for (const [project, list] of byProject) {
		if (await approved(`Remove ${list.length === 1 ? named(list[0]) : `${list.length} files`} from the Xcode project ${project.name}?`, 'Remove Reference')) {
			await runEdit(env, project, async ctx => {
				for (const file of list) {
					await plans.forgetFile(ctx, file);
				}
			}, { message: `Removed ${list.map(named).join(', ')} from ${project.name}.` });
		}
	}
}

async function renamed(env, pairs, projects) {
	const byProject = new Map();
	const fresh = [];
	for (const { from, to } of pairs) {
		const project = projects.find(entry => entry.locate(from));
		if (!project) {
			if (OFFERED.has(posix.extname(to).toLowerCase())) {
				fresh.push(to);
			}
			continue;
		}
		const loc = project.locate(from);
		const target = project.locate(to);
		if (loc.kind === 'synced' && loc.rel !== '' && target?.kind === 'synced' && target.root.id === loc.root.id && !leavesTrace(project, from) && !leavesTrace(project, to)) {
			continue;
		}
		byProject.set(project, [...(byProject.get(project) ?? []), { from, to }]);
	}
	for (const [project, list] of byProject) {
		const moved = list.some(({ from, to }) => posix.dirname(from) !== posix.dirname(to));
		if (await approved(`Update the Xcode project ${project.name} for ${list.length === 1 ? `${named(list[0].from)} ${moved ? 'moved' : `renamed to ${named(list[0].to)}`}` : `${list.length} renamed or moved files`}?`, 'Update Project')) {
			await runEdit(env, project, async ctx => {
				// A single Explorer drop can change several references in this project.
				for (const [index, { from, to }] of list.entries()) {
					const current = index === 0 ? project : load(await ctx.readText(), project.path);
					await plans.renameFile({ ...ctx, project: current }, from, to);
				}
			}, { needsCli: moved, message: `Updated ${project.name}.` });
		}
	}
	if (fresh.length > 0) {
		await created(env, fresh, projects);
	}
}

function register(env) {
	const handle = work => async event => {
		try {
			await work(event);
		} catch (error) {
			vscode.window.showErrorMessage(`The Xcode project was not updated: ${error.message}`);
		}
	};
	return [
		vscode.workspace.onDidCreateFiles(handle(async event => {
			const files = await usable(env, event.files, { onlyOffered: true });
			return files.length > 0 ? created(env, files, await allProjects(env)) : undefined;
		})),
		vscode.workspace.onDidDeleteFiles(handle(async event => {
			const files = await usable(env, event.files, { onlyOffered: false });
			return files.length > 0 ? deleted(env, files, await allProjects(env)) : undefined;
		})),
		vscode.workspace.onDidRenameFiles(handle(async event => {
			const olds = await usable(env, event.files.map(entry => entry.oldUri), { onlyOffered: false });
			const pairs = [];
			for (const { oldUri, newUri } of event.files) {
				if ((oldUri.scheme && oldUri.scheme !== 'file') || (newUri.scheme && newUri.scheme !== 'file')) continue;
				const from = absolutePath(oldUri.fsPath);
				const to = absolutePath(newUri.fsPath);
				if (olds.includes(from) && to && !SKIPPED.test(to) && await insideWorkspace(to, folders())) {
					pairs.push({ from, to });
				}
			}
			return pairs.length > 0 ? renamed(env, pairs, await allProjects(env)) : undefined;
		})),
	];
}

module.exports = { register };
