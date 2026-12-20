'use strict';
// The data of the Xcode Project view, free of the vscode module: what each element has as children and how it looks.
// Elements are plain objects; `describe` turns one into the fields of a tree item. Directories of synchronized folders
// are read when the folder is opened, never before.
const path = require('node:path');
const { productTypeLabel } = require('./pbxproj');
const { projectsOf } = require('./xcworkspace');

const POSIX = path.posix;
const HIDDEN_PROJECTS = /(^|\/)(Pods|Carthage|\.build|DerivedData)\//;

/** The path an element stands for, if any. */
function pathOf(element) {
	switch (element?.type) {
		case 'workspace':
		case 'project':
			return element.path;
		case 'node':
			return element.node.path;
		case 'dir':
		case 'entry':
			return element.dir;
		default:
			return undefined;
	}
}

function createTree({ containers, loadProject, readDir, readText }) {
	async function roots() {
		const all = containers();
		const listed = new Set();
		const workspaces = [];
		for (const container of all.filter(entry => entry.kind === 'workspace')) {
			const projects = projectsOf(await readText(`${container.path}/contents.xcworkspacedata`), container.path).filter(project => !HIDDEN_PROJECTS.test(project));
			projects.forEach(project => listed.add(project));
			workspaces.push({ type: 'workspace', path: container.path, name: container.name, projects });
		}
		const standalone = all.filter(entry => entry.kind === 'project' && !listed.has(entry.path)).map(entry => ({ type: 'project', path: entry.path, name: entry.name }));
		return [...workspaces, ...standalone];
	}

	async function projectChildren(element) {
		const result = await loadProject(element.path);
		if (!result.project) {
			return [{ type: 'message', text: result.error }];
		}
		const { project } = result;
		const out = project.children(project.mainGroup).map(node => nodeElement(project, node));
		if (project.targets.length > 0) {
			out.push({ type: 'targets', project });
		}
		if (project.packages.length > 0) {
			out.push({ type: 'packages', project });
		}
		return out;
	}

	const nodeElement = (project, node) => ({ type: 'node', project, node });

	async function directory(element) {
		const { project, dir, root, rel } = element;
		const synced = project.synced.find(entry => entry.id === root);
		const entries = await readDir(dir);
		entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
		return entries
			.filter(entry => !entry.name.startsWith('.'))
			.map(entry => {
				const childRel = rel ? `${rel}/${entry.name}` : entry.name;
				const excluded = entry.dir ? [] : (synced?.targets ?? []).filter(target => synced.exceptions.get(target.id)?.has(childRel)).map(target => target.name);
				return { type: entry.dir ? 'dir' : 'entry', project, dir: `${dir}/${entry.name}`, root, rel: childRel, excluded };
			});
	}

	async function children(element) {
		if (!element) {
			return roots();
		}
		switch (element.type) {
			case 'workspace':
				return element.projects.map(project => ({ type: 'project', path: project, name: path.basename(project, '.xcodeproj') }));
			case 'project':
				return projectChildren(element);
			case 'node':
				return element.node.kind === 'synced'
					? directory({ project: element.project, dir: element.node.path, root: element.node.id, rel: '' })
					: element.project.children(element.node.id).map(node => nodeElement(element.project, node));
			case 'dir':
				return directory(element);
			case 'targets':
				return element.project.targets.map(target => ({ type: 'target', project: element.project, target }));
			case 'packages':
				return element.project.packages.map(pkg => ({ type: 'package', project: element.project, pkg }));
			case 'package':
				return element.pkg.products.map(product => ({ type: 'product', project: element.project, pkg: element.pkg, product }));
			default:
				return [];
		}
	}

	let single = false;
	const roleKey = element => (element.type === 'node' ? element.node.id : element.type === 'target' ? element.target.id : (element.pkg?.id ?? element.pkg?.name));

	function describe(element) {
		switch (element.type) {
			case 'workspace':
				return { id: element.path, label: element.name, description: 'Workspace', path: element.path, icon: 'root-folder', context: 'workspace', collapsible: single ? 'expanded' : 'collapsed' };
			case 'project':
				return { id: element.path, label: element.name, path: element.path, icon: 'project', context: 'project', collapsible: single ? 'expanded' : 'collapsed' };
			case 'node': {
				const { node, project } = element;
				const id = `${project.path}#${node.id}`;
				if (node.kind === 'file') {
					return { id, label: node.name, path: node.path, openable: Boolean(node.path), icon: node.path ? undefined : 'package', context: 'file', collapsible: 'none', tooltip: node.path, project: project.path };
				}
				if (node.kind === 'synced') {
					return { id, label: node.name, path: node.path, icon: 'folder', context: 'synced', collapsible: 'collapsed', tooltip: node.path, description: 'Folder', project: project.path };
				}
				return { id, label: node.name, path: node.path, folder: true, context: 'group', collapsible: 'collapsed', tooltip: node.path, project: project.path };
			}
			case 'dir':
				return { id: element.dir, label: POSIX.basename(element.dir), path: element.dir, folder: true, context: 'syncedDir', collapsible: 'collapsed', tooltip: element.dir, project: element.project.path };
			case 'entry':
				return {
					id: element.dir,
					label: POSIX.basename(element.dir),
					path: element.dir,
					openable: true,
					context: element.excluded.length > 0 ? 'syncedEntryExcluded' : 'syncedEntry',
					description: element.excluded.length > 0 ? `Not in ${element.excluded.join(', ')}` : undefined,
					collapsible: 'none',
					project: element.project.path,
				};
			case 'targets':
				return { id: `${element.project.path}#targets`, label: 'Targets', icon: 'target', context: 'targets', collapsible: 'collapsed' };
			case 'target':
				return { id: `${element.project.path}#target:${element.target.id}`, label: element.target.name, description: productTypeLabel(element.target.productType), icon: 'symbol-class', context: 'target', collapsible: 'none', project: element.project.path, targetName: element.target.name };
			case 'packages':
				return { id: `${element.project.path}#packages`, label: 'Package Dependencies', icon: 'package', context: 'packages', collapsible: 'collapsed', project: element.project.path };
			case 'package': {
				const { pkg } = element;
				const description = pkg.kind === 'local' ? `Local · ${pkg.location}` : [pkg.requirement, pkg.location].filter(Boolean).join(' · ');
				return { id: `${element.project.path}#package:${roleKey(element)}`, label: pkg.name, description, icon: 'package', context: pkg.kind === 'other' ? 'packageOther' : 'package', collapsible: pkg.products.length > 0 ? 'collapsed' : 'none', tooltip: pkg.location, project: element.project.path };
			}
			case 'message':
				return { id: `message:${element.text}`, label: element.text, icon: 'warning', context: 'message', collapsible: 'none' };
			case 'product':
				return { id: `${element.project.path}#product:${element.pkg.name}:${element.product.name}`, label: element.product.name, description: element.product.targets.join(', '), icon: 'library', context: 'product', collapsible: 'none' };
			default:
				throw new Error(`Unknown element ${element.type}`);
		}
	}

	return {
		children: async element => {
			const result = await children(element);
			if (!element) {
				single = result.length === 1;
			}
			return result;
		},
		describe,
	};
}

module.exports = { createTree, pathOf };
