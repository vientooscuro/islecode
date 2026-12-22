'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');

function catalogs(project, target) {
	const paths = new Set();
	for (const [ref, entries] of project.members) {
		const file = project.paths.get(ref);
		if (file?.endsWith('.xcassets') && entries.some(entry => entry.id === target.id && entry.phase === 'resources')) paths.add(file);
	}
	// Synchronized groups omit references. Probe Xcode's default locations
	// instead of walking the workspace on the way to a menu.
	for (const root of project.synced) {
		if (!root.targets.includes(target)) continue;
		for (const rel of ['Assets.xcassets', 'Resources/Assets.xcassets']) {
			if (!root.exceptions.get(target.id)?.has(rel)) paths.add(path.join(root.dir, rel));
		}
	}
	return paths;
}

async function appIcon(project, target, current) {
	if (!current()) return;
	const configuration = vscode.workspace.getConfiguration('sweetpad.build').get('configuration') || 'Debug';
	const setting = id => {
		const configs = project.configurations(id);
		return (configs.find(config => config.name === configuration) ?? configs[0])?.settings.ASSETCATALOG_COMPILER_APPICON_NAME;
	};
	const name = setting(target.id) ?? setting();
	if (!name || !require('../../xcode-catalogs/catalog-files').leaf(name)) return;
	const root = require('../project-edit').folders().find(folder => project.path.startsWith(folder + path.sep));
	if (!root) return;
	const paths = catalogs(project, target);
	if (!paths.size) return;
	const { previewOf } = require('../../xcode-catalogs/catalog-index');
	// A large app has a catalog per feature, and only one or two of them hold an icon.
	const sets = await Promise.all([...paths].slice(0, 512).map(async catalog => {
		const file = path.join(catalog, name + '.appiconset', 'Contents.json');
		return fs.access(file).then(() => file, () => undefined);
	}));
	for (const file of sets.filter(Boolean).slice(0, 8)) {
		if (!current()) return;
		const { image } = await previewOf({ file, name, kind: 'appiconset', group: '' }, root);
		if (!image || !/\.png$/i.test(image) || !current()) continue;
		const key = await vscode.commands.executeCommand('_islecode.xcode.appIcon', { path: image });
		if (typeof key === 'string' && key && !key.includes('/')) return key;
	}
}

module.exports = { appIcon };
