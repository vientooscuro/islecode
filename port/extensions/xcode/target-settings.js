'use strict';
// Target Settings: an editor tab per target (a webview, because a form with a searchable table of build settings and their
// origin does not fit a Quick Pick), and the package dependency commands (Quick Input flows). All edits go through
// project-edit.js, so they are guarded, refused outside the workspace folders and undoable.
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const plans = require('./lib/settings-plans');
const { createSession } = require('./lib/settings-session');
const { isEdit } = require('./lib/settings-messages');
const { loadXcconfig } = require('./lib/build-settings');
const { page, makeNonce } = require('./lib/webview-page');
const { insideWorkspace } = require('./lib/safe');
const { allProjects, runEdit, folders } = require('./project-edit');
const { projects: cacheOf } = require('./tree');
const ui = require('./ui');

const IDENTITIES = '/usr/bin/security';

const readInside = async file => ((await insideWorkspace(file, folders())) ? fs.readFile(file, 'utf8').catch(() => undefined) : undefined);

function sessionDeps(env, projectPath, panel) {
	const cache = cacheOf(env);
	const current = async () => (await cache.get(projectPath)).project;
	return {
		project: current,
		xcconfigs: async (project, target) => {
			const files = new Set([...project.configurations(), ...project.configurations(target.id)].map(config => config.xcconfig).filter(Boolean));
			const loaded = {};
			for (const file of files) {
				loaded[file] = await loadXcconfig(file, readInside);
			}
			return loaded;
		},
		readText: readInside,
		edit: async (work, message) => {
			const project = await current();
			const result = await runEdit(env, project, work, { message });
			if (!result) {
				throw new Error('The project was not changed.');
			}
			await require('./signing').refreshSigning(projectPath);
			return result;
		},
		resolve: async (project, target, configuration) => {
			const result = await ui.runner(env).capture('xcodebuild', ['-showBuildSettings', '-json', '-project', project.path, '-target', target.name, '-configuration', configuration], { cwd: project.dir });
			if (result.code !== 0) {
				throw new Error(`xcodebuild could not read the settings: ${result.stderr.trim().split('\n').pop()}`);
			}
			return JSON.parse(result.stdout)?.[0]?.buildSettings ?? {};
		},
		identities: async () => {
			const result = await ui.runner(env).capture(IDENTITIES, ['find-identity', '-v', '-p', 'codesigning'], {});
			return result.stdout.split('\n').map(line => line.trim()).filter(Boolean);
		},
		// The app asks Apple. Without its page, as outside macOS, there is no account to add.
		accountTeams: async () => {
			const answer = await vscode.commands.executeCommand('_rscode.xcode.teams').then(undefined, () => undefined);
			const teams = Array.isArray(answer?.teams) ? answer.teams.filter(team => typeof team?.id === 'string' && typeof team.name === 'string') : [];
			return { supported: answer !== undefined, teams: teams.map(({ id, name, kind }) => ({ id, name, kind: typeof kind === 'string' ? kind : '' })), complete: answer?.complete !== false };
		},
		openAccounts: () => vscode.commands.executeCommand('_rscode.xcode.openAccounts'),
		ensureDir: dir => fs.mkdir(dir, { recursive: true }),
		checkPath: file => insideWorkspace(file, folders()),
		post: message => panel()?.webview.postMessage(message.type === 'state' ? { ...message, project: projectLabel(projectPath) } : message),
		warn: text => panel()?.webview.postMessage({ type: 'notice', text }),
		capabilityChanged: (target, label) => require('./signing').offerAfterCapability(env, projectPath, target.name, label),
	};
}

const open = new Map();

function projectLabel(projectPath) {
	const roots = folders();
	const root = roots.find(folder => projectPath.startsWith(folder + path.sep));
	if (!root) return path.basename(projectPath);
	if (roots.length === 1) return path.relative(root, projectPath);
	// Different workspace roots often end in the same "ios" or "App" folder.
	let base = path.dirname(root);
	while (base !== path.dirname(base)) {
		const suffix = path.sep + path.relative(base, root);
		if (!roots.some(other => other !== root && other.endsWith(suffix))) break;
		base = path.dirname(base);
	}
	return path.relative(base, projectPath);
}

// The project and the destination come from the panel, never from a workspace-supplied path or command.
// Recheck the target on disk before revealing its own panel. Navigation must not change the run scheme.
async function navigate(env, projectPath, name, destination) {
	if (typeof name !== 'string' || !name || name.length > 256 || !(await ui.requireTrust())) return;
	if (!(await insideWorkspace(path.join(projectPath, 'project.pbxproj'), folders()))) {
		return vscode.window.showErrorMessage('The project is outside the workspace folders.');
	}
	const cache = cacheOf(env);
	cache.invalidate(projectPath);
	const { project, error } = await cache.get(projectPath);
	if (!project?.targets.some(target => target.isa === 'PBXNativeTarget' && target.name === name)) {
		return vscode.window.showErrorMessage(error ?? 'The target is no longer in this project.');
	}
	const show = destination === 'signing' ? require('./signing').openSigning : openSettings;
	await show(env, projectPath, name, env.context);
}

async function openSettings(env, projectPath, targetName, context) {
	const key = JSON.stringify([projectPath, targetName]);
	const existing = open.get(key);
	if (existing) {
		existing.reveal();
		return;
	}
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	const panel = vscode.window.createWebviewPanel('rscode.xcode.targetSettings', `${targetName} Settings`, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [folder], retainContextWhenHidden: false });
	panel.iconPath = vscode.Uri.joinPath(folder, 'ui', 'target.svg');
	open.set(key, panel);
	const { webview } = panel;
	const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(folder, file)).toString();
	webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('target-settings.js'), styleUri: uri('target-settings.css'), title: `${targetName} Settings` });
	const session = createSession({ targetName, deps: sessionDeps(env, projectPath, () => panel) });
	const writes = new Set();
	const subscriptions = [
		webview.onDidReceiveMessage(async message => {
			if (message?.type === 'switchTarget' || message?.type === 'openSigning') {
				// Clicking a navigation button blurs the current field, posting its write immediately first.
				await Promise.allSettled(writes);
				if (open.get(key) !== panel) return;
				return message.type === 'switchTarget' ? navigate(env, projectPath, message.target, 'settings')
					: navigate(env, projectPath, targetName, 'signing');
			}
			const task = session.onMessage(message);
			if (!isEdit(message?.type)) return task;
			writes.add(task);
			try {
				await task;
			} finally {
				writes.delete(task);
			}
		}),
		// The project changed on disk (Xcode, Git, another command): show it.
		vscode.workspace.createFileSystemWatcher(`**/${projectPath.split('/').pop()}/project.pbxproj`).onDidChange(() => {
			cacheOf(env).invalidate(projectPath);
			session.load();
		}),
	];
	panel.onDidDispose(() => {
		open.delete(key);
		subscriptions.forEach(item => item.dispose());
	});
}

async function pickTarget(env, element) {
	if (element?.type === 'target') {
		return { project: element.project, name: element.target.name };
	}
	const { pick, productIcon, stillCurrent } = require('./lib/picker');
	const { productTypeLabel } = require('./lib/pbxproj');
	const current = stillCurrent(env);
	const projects = await require('./lib/scheme-picker').localProjects(env, current);
	const items = [];
	for (const project of projects) {
		const targets = project.targets.filter(target => target.isa === 'PBXNativeTarget');
		if (!targets.length) continue;
		if (projects.length > 1) items.push({ label: projectLabel(project.path), separator: true });
		for (const target of targets) {
			const { name, productType } = target;
			const active = open.get(JSON.stringify([project.path, name]))?.active;
			const icon = productIcon(productType);
			const appIcon = icon === 'app' ? await require('./lib/app-icon-picker').appIcon(project, target, current).catch(() => undefined) : undefined;
			items.push({ label: name, description: productTypeLabel(productType), icon, appIcon, active, project, name });
		}
	}
	if (!current()) return;
	if (!items.length) return vscode.window.showInformationMessage('No native targets were found in this workspace.');
	const choice = await pick('target', 'Target Settings', items);
	if (choice && await insideWorkspace(path.join(choice.project.path, 'project.pbxproj'), folders()) && current()) return choice;
}

async function targetSettings(env, element) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const choice = await pickTarget(env, element);
	if (choice) {
		await openSettings(env, choice.project.path, choice.name, env.context);
	}
}

const REQUIREMENTS = [
	{ label: 'Up to Next Major Version', kind: 'from', prompt: 'Minimum version, like 1.0.0' },
	{ label: 'Up to Next Minor Version', kind: 'upToNextMinor', prompt: 'Minimum version, like 1.0.0' },
	{ label: 'Exact Version', kind: 'exact', prompt: 'Version, like 1.0.0' },
	{ label: 'Branch', kind: 'branch', prompt: 'Branch name' },
	{ label: 'Commit', kind: 'revision', prompt: 'Commit hash' },
];

async function askRequirement(title) {
	const kind = await vscode.window.showQuickPick(REQUIREMENTS, { title });
	if (!kind) {
		return undefined;
	}
	const value = await vscode.window.showInputBox({ title, prompt: kind.prompt });
	if (!value) {
		return undefined;
	}
	return kind.kind === 'branch' ? { kind: 'branch', branch: value.trim() } : kind.kind === 'revision' ? { kind: 'revision', revision: value.trim() } : { kind: kind.kind, version: value.trim() };
}

async function projectOf(env, element) {
	if (element?.project?.packages) {
		return element.project;
	}
	const projects = await allProjects(env);
	if (projects.length <= 1) {
		return projects[0];
	}
	return (await vscode.window.showQuickPick(projects.map(project => ({ label: project.name, project })), { title: 'Choose a Project' }))?.project;
}

async function addPackageDependency(env, element) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const project = await projectOf(env, element);
	if (!project) {
		return;
	}
	const url = await vscode.window.showInputBox({ title: 'Add Package Dependency', prompt: 'Git URL of the package, or the folder of a local package', placeHolder: 'https://github.com/owner/repo.git' });
	if (!url) {
		return;
	}
	const local = /^(\/|\.)/.test(url.trim());
	const requirement = local ? undefined : await askRequirement('Dependency Rule');
	if (!local && !requirement) {
		return;
	}
	const products = await vscode.window.showInputBox({ title: 'Add Package Dependency', prompt: 'Products to link, separated by commas' });
	const picked = products && (await vscode.window.showQuickPick(project.targets.filter(target => target.isa === 'PBXNativeTarget').map(target => ({ label: target.name, picked: element?.type === 'target' && element.target.name === target.name })), { canPickMany: true, title: 'Link to Targets' }));
	if (!picked || picked.length === 0) {
		return;
	}
	await runEdit(env, project, ctx => plans.addPackage(ctx, { url: url.trim(), requirement, products: products.split(',').map(item => item.trim()).filter(Boolean), targets: picked.map(item => item.label) }), { message: 'Added the package. Resolve it in Xcode or with a build.' });
}

async function pickPackage(project, element, remoteOnly, title) {
	if (element?.type === 'package' && element.pkg.id) {
		return element.pkg;
	}
	const items = project.packages.filter(pkg => pkg.id && (!remoteOnly || pkg.kind === 'remote')).map(pkg => ({ label: pkg.name, description: pkg.requirement || 'Local', detail: pkg.location, pkg }));
	return (await vscode.window.showQuickPick(items, { title }))?.pkg;
}

async function updatePackageDependency(env, element) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const project = await projectOf(env, element);
	const pkg = project && (await pickPackage(project, element, true, 'Update Package Dependency'));
	const requirement = pkg && (await askRequirement(`Dependency Rule of ${pkg.name}`));
	if (requirement) {
		await runEdit(env, project, ctx => plans.updatePackage(ctx, { package: pkg.location, requirement }), { message: `Changed the rule of ${pkg.name}. Resolve it in Xcode or with a build.` });
	}
}

async function removePackageDependency(env, element) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const project = await projectOf(env, element);
	const pkg = project && (await pickPackage(project, element, false, 'Remove Package Dependency'));
	if (!pkg) {
		return;
	}
	const remove = 'Remove Package';
	if ((await vscode.window.showWarningMessage(`Remove ${pkg.name} and its products from ${project.name}?`, { modal: true }, remove)) === remove) {
		await runEdit(env, project, ctx => plans.removePackage(ctx, { package: pkg.location || pkg.name }), { message: `Removed ${pkg.name}.` });
	}
}

function register(env) {
	const commands = { targetSettings, addPackageDependency, updatePackageDependency, removePackageDependency };
	return Object.entries(commands).map(([name, handler]) => vscode.commands.registerCommand(`rscode.xcode.${name}`, (...args) => handler(env, args[0])));
}

module.exports = { register, openSettings, navigate, projectLabel };
