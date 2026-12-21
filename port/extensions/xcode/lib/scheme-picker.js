'use strict';
const path = require('node:path');
const vscode = require('vscode');
const { pick, productIcon, stillCurrent } = require('./picker');
const { insideWorkspace } = require('./safe');
const { productTypeLabel } = require('./pbxproj');
const xcscheme = require('./xcscheme');
const { folders, allProjects } = require('../project-edit');

async function localProjects(env, current, containers = env.containers) {
	const roots = folders();
	const cache = require('../tree').projects(env);
	const local = [];
	for (const container of containers) {
		if (!current()) return [];
		if (container.kind === 'project' || await insideWorkspace(path.join(container.path, 'contents.xcworkspacedata'), roots)) local.push(container);
	}
	return allProjects({ containers: local, projects: {
		async get(file) {
			if (current() && await insideWorkspace(path.join(file, 'project.pbxproj'), roots)) return cache.get(file);
			return {};
		},
	} });
}

function launchConfiguration(text, action = 'LaunchAction') {
	const xml = text?.replace(/<!--[\s\S]*?-->/g, '');
	const value = new RegExp(`<${action}\\b[^>]*?\\bbuildConfiguration\\s*=\\s*"([^"]+)"`).exec(xml)?.[1];
	return value?.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function primaryTarget(text) {
	const xml = text.replace(/<!--[\s\S]*?-->/g, '');
	const action = /<LaunchAction\b[\s\S]*?<\/LaunchAction>/.exec(xml)?.[0];
	const runnable = /<BuildableProductRunnable\b[\s\S]*?<BuildableReference\b[^>]*?\bBlueprintIdentifier\s*=\s*"([^"]+)"/.exec(action)?.[1];
	if (runnable) return runnable;
	const { buildTargets, testTargets } = xcscheme.read(xml);
	return (buildTargets[0] ?? testTargets[0])?.id;
}

// Read each scheme once, including workspace-level schemes with custom names.
// A BlueprintIdentifier belongs to its project, not to the workspace.
async function sourcesFor(env, schemes, current, metadataOnly = false) {
	const { container } = env;
	if (!container || !current()) return;
	const { schemeFiles } = require('../targets');
	const projects = await localProjects(env, current, [container]);
	const roots = folders();
	const files = new Map();
	const names = new Set(schemes);
	const sources = container.kind === 'workspace' ? [container, ...projects] : projects;
	for (const owner of sources) {
		if (!current()) return;
		if (!await insideWorkspace(owner.path, roots)) continue;
		for (const file of await schemeFiles(owner, names).catch(() => [])) {
			const name = path.basename(file.path, '.xcscheme');
			if (!file.text || owner !== container && files.get(name)?.owner === container) continue;
			const prior = files.get(name);
			// A user scheme supersedes a shared one in the same project. An
			// ambiguous name across projects must not inherit the last one's icon.
			files.set(name, prior && prior.owner !== owner ? { ambiguous: true }
				: metadataOnly ? { id: primaryTarget(file.text), configuration: launchConfiguration(file.text), owner } : { file, owner });
		}
	}
	return { files, projects };
}

async function products(env, schemes, current) {
	const source = await sourcesFor(env, schemes, current, true);
	if (!source) return;
	const { files, projects } = source;
	const result = new Map();
	const icons = new Map();
	for (const name of schemes) {
		const ref = files.get(name);
		const id = ref?.id;
		const owners = ref?.ambiguous ? [] : ref?.owner?.targets ? [ref.owner] : projects;
		const matches = owners.flatMap(project => project.targets.filter(t => id ? t.id === id : t.name === name).map(target => ({ project, target })));
		const { project, target } = matches.length === 1 ? matches[0] : {};
		const icon = productIcon(target?.productType);
		const description = target && productTypeLabel(target.productType);
		if (icon === 'app' && !icons.has(target)) {
			const { appIcon } = require('./app-icon-picker');
			icons.set(target, await appIcon(project, target, current).catch(() => undefined));
		}
		result.set(name, { icon, appIcon: icons.get(target), description, configuration: ref?.configuration, editable: !!ref?.owner });
	}
	return result;
}

async function choose(env, schemes, active, signal, commands = false) {
	const current = stillCurrent(env, signal);
	const productsByName = await products(env, schemes, current);
	if (!current() || !productsByName) return;
	env.schemeProducts = productsByName;
	env.productContainer = env.container.path;
	const items = schemes.map(name => ({ ...productsByName.get(name), label: name, active: name === active, scheme: name }));
	if (commands) {
		if (items.length) items.push({ label: '', separator: true });
		if (productsByName.get(active)?.editable) items.push({ label: 'Edit Scheme…', icon: 'edit', command: 'editScheme' });
		items.push({ label: 'New Scheme…', icon: 'new', command: 'newScheme' }, { label: 'Manage Schemes…', icon: 'manage', command: 'manageSchemes' });
	}
	const choice = await pick('scheme', 'Choose Scheme', items, signal);
	if (!choice || !current()) return;
	if (choice.command) {
		const args = choice.command === 'editScheme' ? [{ scheme: active }] : [];
		await vscode.commands.executeCommand('rscode.xcode.' + choice.command, ...args);
		return;
	}
	return choice.scheme;
}

module.exports = { choose, products, sourcesFor, localProjects, launchConfiguration };
