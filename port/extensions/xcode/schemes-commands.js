'use strict';
// New Scheme... and Manage Schemes...: Quick Pick flows over lib/xcscheme.js. A scheme is a small XML file; each change
// replaces whole elements and leaves the rest of the file alone. Shared schemes live in the project (and Git), user schemes
// in the user data folder of the project.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const xcscheme = require('./lib/xcscheme');
const { nativeTargets } = require('./lib/target-new');
const { insideWorkspace, absolutePath } = require('./lib/safe');
const { allProjects, folders, writeAtomic } = require('./project-edit');
const { schemeFiles } = require('./targets');
const ui = require('./ui');

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.()-]{0,63}$/;
const sharedDir = project => path.join(project.path, 'xcshareddata', 'xcschemes');
const userDir = project => path.join(project.path, 'xcuserdata', `${os.userInfo().username}.xcuserdatad`, 'xcschemes');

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

async function pickProject(env) {
	const projects = await allProjects(env);
	return projects.length <= 1 ? projects[0] : (await vscode.window.showQuickPick(projects.map(project => ({ label: project.name, project })), { title: 'Choose a Project' }))?.project;
}

const productOf = (project, target) => project.objects[project.objects[target.id].productReference]?.path ?? target.name;
const ref = (project, target) => ({ id: target.id, name: target.name, product: productOf(project, target) });

async function newScheme(env) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const project = await pickProject(env);
	if (!project) {
		return;
	}
	const name = await vscode.window.showInputBox({ title: 'New Scheme', prompt: 'Scheme name', validateInput: value => (SAFE_NAME.test(value ?? '') ? undefined : 'Letters, digits, spaces, dots, dashes and underscores.') });
	const targets = name && nativeTargets(project);
	const built = targets && (await vscode.window.showQuickPick(targets.map(target => ({ label: target.name, description: target.productType.replace(/^com\.apple\.product-type\./, ''), target })), { canPickMany: true, title: 'Targets to Build', placeHolder: 'The first one runs' }));
	if (!built || built.length === 0) {
		return;
	}
	const tests = built.filter(item => /bundle\.(unit-test|ui-testing)$/.test(item.target.productType));
	const build = built.filter(item => !tests.includes(item));
	const where = await vscode.window.showQuickPick([{ label: 'Shared', description: 'In the project, for everyone', shared: true }, { label: 'User', description: 'Only for you', shared: false }], { title: 'Scheme Visibility' });
	if (!where) {
		return;
	}
	const first = build[0]?.target;
	const text = xcscheme.create({ container: `${project.name}.xcodeproj`, targets: (build.length > 0 ? build : tests).map(item => ref(project, item.target)), testTargets: tests.map(item => ref(project, item.target)), runnable: Boolean(first) && /application|tool/.test(first.productType) });
	const file = path.join(where.shared ? sharedDir(project) : userDir(project), `${name}.xcscheme`);
	if (await fs.stat(file).then(() => true, () => false)) {
		vscode.window.showErrorMessage(`The scheme ${name} already exists.`);
		return;
	}
	await write(file, text);
	vscode.window.showInformationMessage(`Created the ${where.label.toLowerCase()} scheme ${name}.`);
}

async function manageSchemes(env, element) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const project = element?.project?.targets ? element.project : await pickProject(env);
	if (!project) {
		return;
	}
	const files = (await schemeFiles(project)).filter(item => item.text !== undefined);
	const items = files.map(item => ({ label: path.basename(item.path, '.xcscheme'), description: item.path.includes('/xcshareddata/') ? 'Shared' : 'User', item }));
	const matches = items.filter(item => item.label === element?.scheme);
	const chosen = matches.length === 1 ? matches[0] : await vscode.window.showQuickPick(items, { title: 'Manage Schemes', placeHolder: files.length === 0 ? 'No scheme files: use New Scheme' : 'Choose a scheme' });
	if (!chosen) {
		return;
	}
	const { item } = chosen;
	const model = xcscheme.read(item.text);
	const actions = [
		{ label: 'Build Targets...', run: 'build' }, { label: 'Run Arguments...', run: 'args' }, { label: 'Environment Variables...', run: 'env' },
		{ label: 'Test Targets...', run: 'tests' }, { label: 'Test Plans...', run: 'plans' },
		{ label: chosen.description === 'Shared' ? 'Make User Scheme' : 'Make Shared Scheme', run: 'move' }, { label: 'Delete Scheme', run: 'delete' },
	];
	const action = await vscode.window.showQuickPick(actions, { title: chosen.label });
	if (!action) {
		return;
	}
	const natives = nativeTargets(project);
	let next;
	switch (action.run) {
		case 'build': {
			const picked = await vscode.window.showQuickPick(natives.map(target => ({ label: target.name, picked: model.buildTargets.some(entry => entry.id === target.id), target })), { canPickMany: true, title: 'Targets to Build' });
			if (picked) {
				next = item.text;
				for (const entry of model.buildTargets.filter(entry => !picked.some(pick => pick.target.id === entry.id))) {
					next = xcscheme.removeBuildEntry(next, entry.id);
				}
				for (const pick of picked.filter(pick => !model.buildTargets.some(entry => entry.id === pick.target.id))) {
					next = xcscheme.addBuildEntry(next, ref(project, pick.target), `${project.name}.xcodeproj`);
				}
			}
			break;
		}
		case 'tests': {
			const tests = natives.filter(target => /bundle\.(unit-test|ui-testing)$/.test(target.productType));
			const picked = await vscode.window.showQuickPick(tests.map(target => ({ label: target.name, picked: model.testTargets.some(entry => entry.id === target.id), target })), { canPickMany: true, title: 'Test Targets' });
			if (picked) {
				next = item.text;
				for (const entry of model.testTargets.filter(entry => !picked.some(pick => pick.target.id === entry.id))) {
					next = xcscheme.removeTestable(next, entry.id);
				}
				for (const pick of picked.filter(pick => !model.testTargets.some(entry => entry.id === pick.target.id))) {
					next = xcscheme.addTestable(next, ref(project, pick.target), `${project.name}.xcodeproj`);
				}
			}
			break;
		}
		case 'args': {
			const text = await vscode.window.showInputBox({ title: 'Run Arguments', prompt: 'One argument per line is not possible here: separate with " | "', value: model.arguments.map(entry => entry.argument).join(' | ') });
			if (text !== undefined && text !== model.arguments.map(entry => entry.argument).join(' | ')) {
				next = xcscheme.setArguments(item.text, text.split('|').map(part => part.trim()).filter(Boolean).map(argument => ({ argument, enabled: model.arguments.find(entry => entry.argument === argument)?.enabled ?? true })));
			}
			break;
		}
		case 'env': {
			const text = await vscode.window.showInputBox({ title: 'Environment Variables', prompt: 'NAME=value pairs separated by " | "', value: model.environment.map(entry => `${entry.key}=${entry.value}`).join(' | '), validateInput: value => (value.split('|').map(part => part.trim()).filter(Boolean).every(part => /^[A-Za-z_][A-Za-z0-9_]*=/.test(part)) ? undefined : 'Use NAME=value.') });
			if (text !== undefined && text !== model.environment.map(entry => `${entry.key}=${entry.value}`).join(' | ')) {
				next = xcscheme.setEnvironment(item.text, text.split('|').map(part => part.trim()).filter(Boolean).map(part => ({ key: part.slice(0, part.indexOf('=')), value: part.slice(part.indexOf('=') + 1), enabled: model.environment.find(entry => entry.key === part.slice(0, part.indexOf('=')))?.enabled ?? true })));
			}
			break;
		}
		case 'plans': {
			const found = await vscode.workspace.findFiles('**/*.xctestplan', '**/{Pods,.build,DerivedData,node_modules}/**', 50);
			const picked = await vscode.window.showQuickPick(found.map(file => ({ label: path.basename(file.fsPath), description: path.relative(project.dir, file.fsPath), file: file.fsPath, picked: model.testPlans.some(plan => plan.reference === `container:${path.relative(project.dir, file.fsPath)}`) })), { canPickMany: true, title: 'Test Plans', placeHolder: 'The first is the default' });
			if (picked) {
				next = xcscheme.setTestPlans(item.text, picked.map((pick, index) => ({ reference: `container:${path.relative(project.dir, absolutePath(pick.file) ?? pick.file)}`, default: index === 0 })));
			}
			break;
		}
		case 'move': {
			const target = path.join(chosen.description === 'Shared' ? userDir(project) : sharedDir(project), path.basename(item.path));
			await check(item.path, item.text);
			await write(target, item.text);
			try {
				await remove(item.path, item.text);
			} catch (error) {
				await remove(target, item.text);
				throw error;
			}
			vscode.window.showInformationMessage(`${chosen.label} is now a ${chosen.description === 'Shared' ? 'user' : 'shared'} scheme.`);
			return;
		}
		case 'delete': {
			const confirm = 'Delete Scheme';
			if ((await vscode.window.showWarningMessage(`Delete the scheme ${chosen.label}?`, { modal: true, detail: 'The scheme file is removed. Targets are not touched.' }, confirm)) === confirm) {
				await remove(item.path, item.text);
				vscode.window.showInformationMessage(`Deleted ${chosen.label}.`);
			}
			return;
		}
		default:
			return;
	}
	if (next !== undefined && next !== item.text) {
		await write(item.path, next, item.text);
		vscode.window.showInformationMessage(`Updated ${chosen.label}.`);
	}
}

async function editScheme(env, element) {
	if (!await ui.requireTrust()) return;
	const name = element?.scheme ?? ui.currentSelection(env).scheme;
	if (!env.container || !name || typeof name !== 'string') {
		return vscode.window.showInformationMessage('Select a scheme to edit.');
	}
	const current = require('./lib/picker').stillCurrent(env);
	const { sourcesFor, launchConfiguration } = require('./lib/scheme-picker');
	const source = await sourcesFor(env, [name], current);
	if (!current()) return;
	const { owner, file } = source.files.get(name) ?? {};
	if (!file) return vscode.window.showWarningMessage('The selected scheme needs a unique, local scheme file.');
	const { editor } = require('./lib/edit-xcode');
	const adapter = editor(name, owner, file, source.projects, ref, async (next, expected) => {
		const selected = (await sourcesFor(env, [name], current))?.files.get(name);
		if (!current() || selected?.file?.path !== file.path) throw new Error('The scheme location changed. Reopen Edit Scheme.');
		await write(file.path, next, expected);
		if (!current()) return;
		const configuration = launchConfiguration(next);
		const product = env.productContainer === env.container.path && env.schemeProducts?.get(name);
		if (product) product.configuration = configuration;
		if (env.launch?.path === env.container.path && env.launch.scheme === name) env.launch.configuration = configuration;
		ui.refreshToolbar(env);
		env.destinationChanged?.fire();
	});
	return require('../schemes/scheme-editor').open(env, adapter);
}

function register(env) {
	const commands = { newScheme, manageSchemes, editScheme };
	return Object.entries(commands).map(([name, handler]) => vscode.commands.registerCommand(`rscode.xcode.${name}`, (...args) => handler(env, args[0])));
}

module.exports = { register };
