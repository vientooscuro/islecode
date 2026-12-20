'use strict';
// Delete Target: removes the target, what only it owns, and every reference to it in other targets, as text edits that
// undo New Target exactly. The files on disk are not touched: the plan lists them and the caller asks.
const { Doc } = require('./pbxtext');
const { settingPath } = require('./settings-session');

const MANAGED_EMBEDS = new Set(['Embed Foundation Extensions', 'Embed ExtensionKit Extensions', 'Embed App Clips', 'Embed Watch Content', 'Embed Frameworks']);

/** Returns { text, files, targetName } where `files` are the folders and files that belonged to the target alone. */
function deleteTarget(project, targetId) {
	const objects = project.objects;
	const target = objects[targetId];
	if (target?.isa !== 'PBXNativeTarget') {
		throw new Error('Choose a target of the project.');
	}
	const doc = new Doc(project.text);
	const files = [];
	const productRef = target.productReference;
	const gone = new Set();
	const remove = id => {
		if (id && !gone.has(id) && objects[id]) {
			gone.add(id);
			doc.removeObject(id);
		}
	};

	// Other targets: dependencies on this one, and its product in their link and embed phases.
	for (const other of project.targets) {
		if (other.id === targetId) {
			continue;
		}
		const object = objects[other.id];
		for (const dependencyId of object.dependencies ?? []) {
			const dependency = objects[dependencyId];
			if (dependency?.target === targetId) {
				doc.listRemove(other.id, ['dependencies'], dependencyId);
				remove(dependency.targetProxy);
				remove(dependencyId);
			}
		}
		for (const phaseId of [...(object.buildPhases ?? [])]) {
			const phase = objects[phaseId];
			const mine = (phase?.files ?? []).filter(fileId => productRef && objects[fileId]?.fileRef === productRef);
			for (const fileId of mine) {
				doc.listRemove(phaseId, ['files'], fileId);
				remove(fileId);
			}
			const empty = mine.length === phase?.files?.length;
			if (mine.length > 0 && empty && ((phase.isa === 'PBXCopyFilesBuildPhase' && MANAGED_EMBEDS.has(phase.name)) || phase.isa === 'PBXFrameworksBuildPhase')) {
				doc.listRemove(other.id, ['buildPhases'], phaseId);
				remove(phaseId);
			}
		}
	}

	// Attributes of the project.
	const attributes = project.root.attributes?.TargetAttributes ?? {};
	for (const [key, value] of Object.entries(attributes)) {
		if (key === targetId) {
			doc.dictRemove(project.rootId, ['attributes', 'TargetAttributes'], key);
		} else if (value?.TestTargetID === targetId) {
			doc.dictRemove(project.rootId, ['attributes', 'TargetAttributes', key], 'TestTargetID');
		}
	}
	if (project.root.attributes?.TargetAttributes && doc.dictPruneEmpty(project.rootId, ['attributes', 'TargetAttributes']) && Object.keys(project.root.attributes).length === 1) {
		doc.dictPruneEmpty(project.rootId, ['attributes']);
	}
	doc.listRemove(project.rootId, ['targets'], targetId);
	if (productRef && project.root.productRefGroup) {
		doc.listRemove(project.root.productRefGroup, ['children'], productRef);
	}

	// What the target owns: configurations, phases and their build files.
	const list = objects[target.buildConfigurationList];
	(list?.buildConfigurations ?? []).forEach(remove);
	remove(target.buildConfigurationList);
	const exclusive = new Set();
	const support = new Set();
	const sharedSettings = new Set();
	for (const other of project.targets) {
		for (const config of project.configurations(other.id)) {
			for (const key of ['INFOPLIST_FILE', 'CODE_SIGN_ENTITLEMENTS', 'SWIFT_OBJC_BRIDGING_HEADER']) {
				const value = config.settings[key];
				const file = typeof value === 'string' && settingPath(project, other, value);
				if (file) (other.id === targetId ? support : sharedSettings).add(file);
			}
		}
	}
	for (const phaseId of target.buildPhases ?? []) {
		const phase = objects[phaseId];
		for (const fileId of phase?.files ?? []) {
			const ref = objects[fileId]?.fileRef;
			if (phase.isa !== 'PBXFrameworksBuildPhase' && ref && project.parents.has(ref) && !sharedSettings.has(project.paths.get(ref)) && project.members.get(ref)?.every(member => member.id === targetId)) {
				exclusive.add(ref);
			}
			remove(fileId);
		}
		remove(phaseId);
	}
	for (const dependencyId of target.dependencies ?? []) {
		remove(objects[dependencyId]?.targetProxy);
		remove(dependencyId);
	}
	remove(targetId);
	remove(productRef);

	// Synchronized folders only this target builds, and its exception sets in shared ones.
	for (const rootId of target.fileSystemSynchronizedGroups ?? []) {
		const group = objects[rootId];
		const shared = project.targets.some(other => other.id !== targetId && other.syncedRoots.includes(rootId));
		if (shared) {
			for (const setId of group.exceptions ?? []) {
				if (objects[setId]?.target === targetId) {
					doc.listRemove(rootId, ['exceptions'], setId);
					remove(setId);
				}
			}
			if ((group.exceptions ?? []).every(setId => gone.has(setId)) && (group.exceptions ?? []).length > 0) {
				doc.dictRemove(rootId, [], 'exceptions');
			}
			continue;
		}
		(group.exceptions ?? []).forEach(remove);
		const folder = project.paths.get(rootId);
		if (folder && ![...sharedSettings].some(file => file.startsWith(`${folder}/`))) files.push(folder);
		doc.listRemove(project.parents.get(rootId), ['children'], rootId);
		remove(rootId);
	}

	// Classic groups do not own their directories. A loose file may be a document unrelated to the target.
	const touched = new Set();
	for (const ref of exclusive) {
		const parent = project.parents.get(ref);
		doc.listRemove(parent, ['children'], ref);
		touched.add(parent);
		files.push(project.paths.get(ref));
		remove(ref);
	}
	const mainGroup = project.mainGroup;
	for (let group of touched) {
		while (group && group !== mainGroup && !gone.has(group) && objects[group]?.isa === 'PBXGroup') {
			const left = (objects[group].children ?? []).filter(child => !gone.has(child));
			const loose = left.filter(child => objects[child]?.isa === 'PBXFileReference' && !project.members.has(child) && support.has(project.paths.get(child)) && !sharedSettings.has(project.paths.get(child)));
			if (left.length !== loose.length) {
				break;
			}
			loose.forEach(child => {
				files.push(project.paths.get(child));
				remove(child);
			});
			const parent = project.parents.get(group);
			doc.listRemove(parent, ['children'], group);
			remove(group);
			group = parent;
		}
	}
	return { text: doc.text, files: [...new Set(files.filter(Boolean))], targetName: target.name, targetId, removed: gone };
}

module.exports = { deleteTarget };
