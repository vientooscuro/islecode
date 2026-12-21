'use strict';
// The data of the Xcode Project view, free of the vscode module: what each element has as children and how it looks.
// Elements are plain objects; `describe` turns one into the fields of a tree item. Directories of synchronized folders
// are read when the folder is opened, never before.
const path = require('node:path');
const { productTypeLabel } = require('./pbxproj');
const { readPins, resolvedPackages } = require('./resolved-packages');
const { projectsOf } = require('./xcworkspace');

const POSIX = path.posix;
const BUNDLE = /\.(?:xcassets|xcdatamodeld?)$/i;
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

function createTree({ containers, loadProject, readDir, readPackage, readText = async () => '' }) {
	async function pinsOf(workspace) {
		return readPins(await readText(`${workspace}/xcshareddata/swiftpm/Package.resolved`));
	}

	let cached;
	function roots() {
		const all = containers();
		if (cached?.all !== all) {
			cached = { all, items: readRoots(all) };
		}
		return cached.items;
	}

	async function readRoots(all) {
		const listed = new Set();
		const workspaces = [];
		for (const container of all.filter(entry => entry.kind === 'workspace')) {
			const refs = projectsOf(await readText(`${container.path}/contents.xcworkspacedata`), container.path);
			const projects = [...new Set(refs)].filter(project => !HIDDEN_PROJECTS.test(project) && !listed.has(project));
			projects.forEach(project => listed.add(project));
			const pins = await pinsOf(container.path);
			workspaces.push({ type: 'workspace', path: container.path, name: container.name, projects, pins, shared: projects.length === 1 ? undefined : resolvedPackages([], pins) });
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
		const workspace = element.parent;
		const pins = workspace?.pins ?? await pinsOf(`${element.path}/project.xcworkspace`);
		// A shared lockfile cannot tell which project pulled in a transitive dependency.
		const packages = resolvedPackages(project.packages, pins, !workspace?.pins || workspace.projects.length === 1);
		if (packages.length > 0) {
			out.push({ type: 'packages', project, packages, container: workspace?.path ?? project.path, owner: project.path });
		}
		return out;
	}

	const nodeElement = (project, node) => ({ type: 'node', project, node });

	function syncedChild(project, synced, rel, directory) {
		const excluded = directory ? [] : synced.targets.filter(target => synced.exceptions.get(target.id)?.has(rel)).map(target => target.name);
		return { type: directory && !BUNDLE.test(rel) ? 'dir' : 'entry', project, dir: POSIX.join(synced.dir, rel), root: synced.id, rel, excluded };
	}

	async function directory(element) {
		const { project, dir, root, rel } = element;
		const synced = project.synced.find(entry => entry.id === root);
		if (!synced) {
			return [];
		}
		const entries = await readDir(dir);
		entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
		return entries
			.filter(entry => !entry.name.startsWith('.'))
			.map(entry => syncedChild(project, synced, rel ? `${rel}/${entry.name}` : entry.name, entry.dir));
	}

	async function packageChildren(element) {
		const { pkg, project } = element;
		const products = element.type === 'package' ? pkg.products.map(product => ({ type: 'product', project, pkg, product })) : [];
		if (!readPackage || pkg.kind === 'other') return products;

		const id = describe(element).id;
		const entries = await readPackage(element);
		if (!entries) {
			const text = element.type === 'packageDir' ? 'Folder Unavailable' : pkg.kind === 'local' ? 'Local Package Not Found' : 'Resolve Packages in Xcode to View Sources';
			return [{ type: 'message', id: `${id}/unavailable`, text }, ...products];
		}
		entries.sort((a, b) => a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1);
		const sources = entries.map(entry => ({
			type: entry.dir ? 'packageDir' : 'packageFile', pkg, path: entry.path, id: `${id}/${entry.name}`,
		}));
		return [...sources, ...products];
	}

	// extHostTreeViews.ts resolves a previously unseen element by id through getParent. Use the
	// project's existing path index so only the host reads directories as it opens those parents.
	function fileElement(owner, project, file) {
		// Reveal the package row for a selected asset or version, even inside a synchronized folder.
		let hit = project.locate(file);
		if (!hit || hit.kind === 'synced') {
			const bundle = /^(.+?\.(?:xcassets|xcdatamodeld?))\//i.exec(file)?.[1];
			if (bundle) hit = project.locate(bundle) ?? hit;
		}
		if (!hit || hit.kind === 'group') {
			return;
		}
		const trail = [];
		for (let id = (hit.ref ?? hit.root).id; id !== project.mainGroup; id = project.parents.get(id)) {
			trail.push(project.node(id));
		}
		let item = owner;
		for (const node of trail.reverse()) {
			item = { ...nodeElement(project, node), parent: item };
		}
		if (hit.kind === 'synced' && hit.rel) {
			const parts = hit.rel.split('/');
			if (parts.some(part => part.startsWith('.'))) {
				return;
			}
			const synced = project.synced.find(entry => entry.id === hit.root.id);
			let rel = '';
			for (const part of parts) {
				rel = rel ? `${rel}/${part}` : part;
				item = { ...syncedChild(project, synced, rel, rel !== hit.rel), parent: item };
			}
		}
		return item;
	}

	async function find(file, cancelled = () => false) {
		for (const root of await children()) {
			for (const item of root.type === 'workspace' ? await children(root) : [root]) {
				if (item.type !== 'project') continue;
				if (cancelled()) {
					return;
				}
				const { project } = await loadProject(item.path);
				if (cancelled()) {
					return;
				}
				const found = project && fileElement(item, project, file);
				if (found) {
					return found;
				}
			}
		}
	}

	async function children(element) {
		const result = await loadChildren(element);
		if (!element) {
			single = result.length === 1;
		} else {
			for (const child of result) {
				child.parent = element;
			}
		}
		return result;
	}

	async function loadChildren(element) {
		if (!element) {
			return roots();
		}
		switch (element.type) {
			case 'workspace': {
				const items = element.projects.map(project => ({ type: 'project', path: project, name: path.basename(project, '.xcodeproj') }));
				if (element.shared?.length) {
					items.push({ type: 'packages', owner: element.path, packages: element.shared });
				}
				return items;
			}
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
				return element.packages.map(pkg => ({ type: 'package', container: element.container ?? element.owner, owner: element.owner, project: element.project, pkg }));
			case 'package':
			case 'packageDir':
				return packageChildren(element);
			default:
				return [];
		}
	}

	let single = false;
	const roleKey = element => (element.type === 'node' ? element.node.id : element.type === 'target' ? element.target.id : (element.pkg?.id ?? element.pkg?.name));
	const syncedId = element => `${element.project.path}#${element.root}/${element.rel}`;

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
					return { id, label: node.name, path: node.path, folder: true, context: 'synced', collapsible: 'collapsed', tooltip: node.path, description: 'Folder', project: project.path };
				}
				return { id, label: node.name, path: node.path, folder: true, context: 'group', collapsible: 'collapsed', tooltip: node.path, project: project.path };
			}
			case 'dir':
				return { id: syncedId(element), label: POSIX.basename(element.dir), path: element.dir, folder: true, context: 'syncedDir', collapsible: 'collapsed', tooltip: element.dir, project: element.project.path };
			case 'entry':
				return {
					id: syncedId(element),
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
				return { id: `${element.owner}#packages`, label: 'Package Dependencies', icon: 'package', context: element.project ? 'packages' : 'packageOther', collapsible: 'expanded', project: element.project?.path };
			case 'package': {
				const { pkg } = element;
				const fallback = pkg.kind === 'local' ? `Local · ${pkg.location}` : [pkg.requirement, pkg.location].filter(Boolean).join(' · ');
				return { id: `${element.owner}#package:${roleKey(element)}`, label: pkg.name, description: pkg.version || fallback, icon: 'package', context: pkg.kind === 'other' || pkg.kind === 'resolved' ? 'packageOther' : 'package', collapsible: 'collapsed', tooltip: pkg.version ? fallback : pkg.location, project: element.project?.path };
			}
			case 'packageDir':
			case 'packageFile': {
				const folder = element.type === 'packageDir';
				return { id: element.id, label: POSIX.basename(element.path), path: element.path, folder, openable: !folder, context: element.type, collapsible: folder ? 'collapsed' : 'none', tooltip: element.path };
			}
			case 'message':
				return { id: element.id ?? `message:${element.text}`, label: element.text, icon: 'warning', context: 'message', collapsible: 'none' };
			case 'product':
				return { id: `${element.project.path}#product:${element.pkg.name}:${element.product.name}`, label: element.product.name, description: element.product.targets.join(', '), icon: 'library', context: 'product', collapsible: 'none' };
			default:
				throw new Error(`Unknown element ${element.type}`);
		}
	}

	return {
		children,
		parent: element => element.parent,
		find,
		invalidate() { cached = undefined; },
		describe,
	};
}

module.exports = { createTree, pathOf };
