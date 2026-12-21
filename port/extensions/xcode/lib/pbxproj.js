'use strict';
// A read-only model of one project.pbxproj: the navigator tree as Xcode shows it, targets, what each target builds,
// synchronized folders with their exceptions, and Swift package dependencies. Edits go through the sweetpad CLI
// (lib/pbxedit.js), so this stays a reader and also works when SweetPad is off.
const path = require('node:path');
const { parse } = require('./plist');
const { projectPath } = require('./safe');

const posix = path.posix;
const PHASES = { PBXSourcesBuildPhase: 'sources', PBXResourcesBuildPhase: 'resources', PBXHeadersBuildPhase: 'headers', PBXFrameworksBuildPhase: 'frameworks', PBXCopyFilesBuildPhase: 'copy' };
const GROUPS = new Set(['PBXGroup', 'PBXVariantGroup', 'XCVersionGroup']);
const SYNCED = 'PBXFileSystemSynchronizedRootGroup';
const FILES = new Set(['PBXFileReference', 'PBXReferenceProxy']);

const PRODUCT_TYPES = {
	application: 'Application',
	'application.on-demand-install-capable': 'App Clip',
	'application.watchapp2': 'Watch App',
	'application.watchapp2-container': 'Watch App Container',
	framework: 'Framework',
	'framework.static': 'Static Framework',
	'library.static': 'Static Library',
	'library.dynamic': 'Dynamic Library',
	'bundle.unit-test': 'Unit Test Bundle',
	'bundle.ui-testing': 'UI Test Bundle',
	bundle: 'Bundle',
	'app-extension': 'App Extension',
	'app-extension.messages': 'Messages Extension',
	'extensionkit-extension': 'ExtensionKit Extension',
	'xpc-service': 'XPC Service',
	tool: 'Command Line Tool',
	'kernel-extension': 'Kernel Extension',
	'driver-extension': 'Driver Extension',
	'xcode-extension': 'Xcode Extension',
	'metal-library': 'Metal Library',
	'test-bundle': 'Test Bundle',
};

function productTypeLabel(type) {
	const key = typeof type === 'string' ? type.replace(/^com\.apple\.product-type\./, '') : undefined;
	return key === undefined ? 'Aggregate' : (PRODUCT_TYPES[key] ?? key);
}

function requirementLabel(requirement) {
	if (!requirement) {
		return '';
	}
	switch (requirement.kind) {
		case 'upToNextMajorVersion':
			return `Up to Next Major ${requirement.minimumVersion}`;
		case 'upToNextMinorVersion':
			return `Up to Next Minor ${requirement.minimumVersion}`;
		case 'exactVersion':
			return `Exact ${requirement.version}`;
		case 'versionRange':
			return `Range ${requirement.minimumVersion} to ${requirement.maximumVersion}`;
		case 'branch':
			return `Branch ${requirement.branch}`;
		case 'revision':
			return `Commit ${requirement.revision}`;
		default:
			return requirement.kind ?? '';
	}
}

function packageName(object) {
	if (object.repositoryURL) {
		return object.repositoryURL.replace(/\/+$/, '').split(/[/:]/).pop().replace(/\.git$/i, '');
	}
	return posix.basename(object.relativePath ?? '');
}

class Project {
	constructor(text, xcodeprojPath) {
		const { value, spans } = parse(text);
		this.text = text;
		this.spans = spans;
		this.path = xcodeprojPath;
		this.name = path.basename(xcodeprojPath, '.xcodeproj');
		this.objects = value.objects ?? {};
		const root = this.objects[value.rootObject];
		if (root?.isa !== 'PBXProject') {
			throw new Error('The project has no root object');
		}
		this.root = root;
		this.rootId = value.rootObject;
		this.dir = root.projectDirPath ? projectPath(root.projectDirPath, path.dirname(xcodeprojPath)) : path.dirname(xcodeprojPath);
		this.mainGroup = root.mainGroup;
		this.paths = new Map();
		this.parents = new Map();
		this.nodes = new Map();
		this.walk(this.mainGroup, undefined, this.dir);
		this.indexTargets();
		this.indexSynced();
	}

	walk(id, parent, base) {
		const object = this.objects[id];
		if (!object) {
			return;
		}
		const resolved = this.resolve(object, base);
		this.paths.set(id, resolved);
		this.parents.set(id, parent);
		if (GROUPS.has(object.isa)) {
			for (const child of object.children ?? []) {
				this.walk(child, id, resolved);
			}
		}
	}

	// Every path of the project file goes through projectPath: absolute, normalized, or undefined.
	resolve(object, base) {
		const raw = object.path;
		switch (object.sourceTree ?? '<group>') {
			case '<group>':
				return raw === undefined ? base : base === undefined ? undefined : projectPath(raw, base);
			case 'SOURCE_ROOT':
				return raw === undefined ? this.dir : projectPath(raw, this.dir);
			case '<absolute>':
				return projectPath(raw, this.dir);
			default:
				return undefined;
		}
	}

	node(id) {
		let node = this.nodes.get(id);
		if (!node) {
			const object = this.objects[id];
			const kind = object.isa === SYNCED ? 'synced' : GROUPS.has(object.isa) ? 'group' : 'file';
			const own = object.name ?? (object.path === undefined ? undefined : posix.basename(object.path));
			node = { id, isa: object.isa, kind, name: id === this.mainGroup ? this.name : (own ?? ''), path: this.paths.get(id), own: object.path !== undefined };
			this.nodes.set(id, node);
		}
		return node;
	}

	children(id) {
		const object = this.objects[id];
		return object && GROUPS.has(object.isa) ? (object.children ?? []).filter(child => this.objects[child]).map(child => this.node(child)) : [];
	}

	indexTargets() {
		this.members = new Map();
		this.targets = [];
		for (const id of this.root.targets ?? []) {
			const object = this.objects[id];
			if (!object) {
				continue;
			}
			const target = { id, isa: object.isa, name: object.name, productType: object.productType, syncedRoots: object.fileSystemSynchronizedGroups ?? [], phases: new Set() };
			this.targets.push(target);
			for (const phaseId of object.buildPhases ?? []) {
				const phase = this.objects[phaseId];
				const kind = PHASES[phase?.isa];
				if (kind) {
					target.phases.add(kind);
				}
				for (const fileId of kind ? (phase.files ?? []) : []) {
					const ref = this.objects[fileId]?.fileRef;
					if (ref) {
						const list = this.members.get(ref) ?? [];
						list.push({ id, name: object.name, phase: kind });
						this.members.set(ref, list);
					}
				}
			}
		}
	}

	indexSynced() {
		this.synced = [];
		for (const id of this.paths.keys()) {
			const object = this.objects[id];
			if (object.isa !== SYNCED || !this.paths.get(id)) {
				continue;
			}
			const exceptions = new Map();
			for (const setId of object.exceptions ?? []) {
				const set = this.objects[setId];
				if (set?.isa === 'PBXFileSystemSynchronizedBuildFileExceptionSet' && set.target) {
					exceptions.set(set.target, new Set(set.membershipExceptions ?? []));
				}
			}
			const targets = this.targets.filter(target => target.syncedRoots.includes(id));
			this.synced.push({ id, dir: this.paths.get(id), exceptions, targets });
		}
	}

	/** The reference, group or synchronized folder at `file`, and who builds it. Undefined when the project holds none. */
	locate(file) {
		this.pathIndex ??= this.indexPaths();
		const exact = this.pathIndex.files.get(file);
		if (exact) {
			return { kind: 'classic', ref: this.node(exact), group: this.node(this.parents.get(exact)), targets: this.members.get(exact) ?? [] };
		}
		for (const root of this.synced) {
			if (file === root.dir || file.startsWith(`${root.dir}/`)) {
				const rel = posix.relative(root.dir, file);
				const targets = root.targets.map(target => ({ id: target.id, name: target.name, member: rel !== '' && !root.exceptions.get(target.id)?.has(rel) }));
				return { kind: 'synced', root: this.node(root.id), rel, targets };
			}
		}
		const group = this.pathIndex.groups.get(file);
		return group ? { kind: 'group', group: this.node(group) } : undefined;
	}

	indexPaths() {
		const files = new Map();
		const groups = new Map();
		for (const [id, resolved] of this.paths) {
			const object = this.objects[id];
			if (resolved === undefined) {
				continue;
			}
			if (FILES.has(object.isa) || (GROUPS.has(object.isa) && /\.[A-Za-z0-9]+$/.test(object.path ?? '') && object.isa !== 'PBXGroup')) {
				if (!files.has(resolved)) {
					files.set(resolved, id);
				}
			} else if (object.isa === 'PBXGroup' && (object.path !== undefined || id === this.mainGroup)) {
				// A group with a path of its own is the folder; one without only organizes and shares its parent's folder.
				groups.set(resolved, id);
			}
		}
		return { files, groups };
	}

	/** The group that holds `dir`, or the nearest ancestor group with the path components still missing under it. */
	groupFor(dir) {
		this.pathIndex ??= this.indexPaths();
		const rest = [];
		for (let current = dir; ; current = posix.dirname(current)) {
			const id = this.pathIndex.groups.get(current);
			if (id) {
				return { group: this.node(id), rest: rest.reverse() };
			}
			if (current === '/' || current === '.') {
				return undefined;
			}
			rest.push(posix.basename(current));
		}
	}

	/** The build configurations of the project (`ownerId` omitted) or of a target: name, stored settings, and the path of its xcconfig. */
	configurations(ownerId = this.rootId) {
		const list = this.objects[this.objects[ownerId]?.buildConfigurationList];
		return (list?.buildConfigurations ?? []).map(id => this.objects[id]).filter(Boolean).map(config => ({
			name: config.name,
			settings: config.buildSettings ?? {},
			xcconfig: config.baseConfigurationReference ? this.paths.get(config.baseConfigurationReference) : undefined,
		}));
	}

	get packages() {
		const packages = [];
		const byId = new Map();
		for (const id of this.root.packageReferences ?? []) {
			const object = this.objects[id];
			if (object) {
				const entry = {
					id,
					kind: object.isa === 'XCLocalSwiftPackageReference' ? 'local' : 'remote',
					name: packageName(object),
					location: object.repositoryURL ?? object.relativePath ?? '',
					requirement: requirementLabel(object.requirement),
					products: [],
				};
				packages.push(entry);
				byId.set(id, entry);
			}
		}
		const loose = [];
		for (const target of this.root.targets ?? []) {
			const object = this.objects[target];
			for (const productId of object?.packageProductDependencies ?? []) {
				const product = this.objects[productId];
				const owner = byId.get(product?.package) ?? packages.find(entry => entry.kind === 'local' && entry.name === product?.productName) ?? (packages.filter(entry => entry.kind === 'local').length === 1 && !product?.package ? packages.find(entry => entry.kind === 'local') : undefined);
				const list = owner ? owner.products : loose;
				const known = list.find(entry => entry.name === product?.productName);
				if (known) {
					known.targets.push(object.name);
				} else if (product) {
					list.push({ name: product.productName, targets: [object.name] });
				}
			}
		}
		if (loose.length > 0) {
			packages.push({ id: undefined, kind: 'other', name: 'Other Products', location: '', requirement: '', products: loose });
		}
		return packages;
	}
}

function load(text, xcodeprojPath) {
	return new Project(text, xcodeprojPath);
}

module.exports = { load, packageName, productTypeLabel, requirementLabel, Project };
