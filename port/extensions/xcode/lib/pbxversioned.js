'use strict';
// Core Data models in a project file: an XCVersionGroup (X.xcdatamodeld) of one file reference per version, a current
// version, and a build file for each target that compiles it. Text edits with their exact inverses (lib/pbxtext.js).
const path = require('node:path');
const { Doc } = require('./pbxtext');

const posix = path.posix;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;

function checkName(name, ext) {
	if (typeof name !== 'string' || !NAME.test(name) || name.includes('..') || !name.endsWith(ext)) {
		throw new Error(`"${String(name)}" is not a ${ext} name.`);
	}
}

const sourcesOf = (project, targetId) => (project.objects[targetId]?.buildPhases ?? []).find(id => project.objects[id]?.isa === 'PBXSourcesBuildPhase');

/**
 * Adds `<dir>/X.xcdatamodeld` with its versions to the classic group that holds `dir`, and to the Sources phase of
 * `targetIds`. `versions` are names like "X.xcdatamodel"; `current` is one of them.
 */
function addModel(project, { folder, versions, current, targetIds = [] }) {
	const model = posix.basename(folder);
	checkName(model, '.xcdatamodeld');
	versions.forEach(version => checkName(version, '.xcdatamodel'));
	if (!versions.includes(current)) {
		throw new Error('The current version is not one of the versions.');
	}
	const place = project.groupFor(posix.dirname(folder));
	if (!place || place.rest.length > 0) {
		throw new Error('The folder is not inside a group of the project. Add its parent folder to the project first.');
	}
	if (project.locate(folder)) {
		throw new Error(`${model} is already in the project.`);
	}
	const doc = new Doc(project.text);
	const labels = new Map();
	const groupId = doc.id(`${folder}:model`);
	labels.set(groupId, model);
	const refs = versions.map(version => {
		const id = doc.id(`${folder}:${version}`);
		labels.set(id, version);
		doc.addObject(id, { isa: 'PBXFileReference', lastKnownFileType: 'wrapper.xcdatamodel', path: version, sourceTree: '<group>' }, labels);
		return id;
	});
	const currentId = refs[versions.indexOf(current)];
	doc.addObject(groupId, { isa: 'XCVersionGroup', children: refs, currentVersion: currentId, path: model, sourceTree: '<group>', versionGroupType: 'wrapper.xcdatamodel' }, labels);
	doc.listAdd(place.group.id, ['children'], `${groupId} /* ${model} */`);
	for (const targetId of targetIds) {
		const phase = sourcesOf(project, targetId);
		if (!phase) {
			throw new Error(`${project.objects[targetId]?.name ?? targetId} has no Sources phase.`);
		}
		const build = doc.id(`${folder}:build:${targetId}`);
		labels.set(build, `${model} in Sources`);
		doc.addObject(build, { isa: 'PBXBuildFile', fileRef: groupId }, labels);
		doc.listAdd(phase, ['files'], `${build} /* ${model} in Sources */`);
	}
	return { text: doc.text, groupId };
}

/** A new model version (a new X.xcdatamodel folder); with `makeCurrent` it becomes the current one. */
function addVersion(project, groupId, version, makeCurrent) {
	const group = project.objects[groupId];
	if (group?.isa !== 'XCVersionGroup') {
		throw new Error('This is not a versioned model.');
	}
	checkName(version, '.xcdatamodel');
	const doc = new Doc(project.text);
	const id = doc.id(`${groupId}:${version}`);
	const labels = new Map([[id, version]]);
	doc.addObject(id, { isa: 'PBXFileReference', lastKnownFileType: 'wrapper.xcdatamodel', path: version, sourceTree: '<group>' }, labels);
	doc.listAdd(groupId, ['children'], `${id} /* ${version} */`);
	const out = { doc, id };
	if (makeCurrent) {
		return setCurrent(project, groupId, id, out);
	}
	return { text: doc.text, versionId: id };
}

/** `currentVersion` of the group points at the version reference `versionId`. */
function setCurrent(project, groupId, versionId, carried) {
	const doc = carried?.doc ?? new Doc(project.text);
	const span = doc.locate(groupId, ['currentVersion']);
	const label = carried ? undefined : project.objects[versionId]?.path;
	const name = label ?? (doc.objects[versionId]?.path ?? '');
	doc.splice(span.start, span.end, `${versionId} /* ${name} */`);
	return { text: doc.text, versionId };
}

/** The model, its versions and the build entries of every target come out; nothing else changes. */
function removeModel(project, groupId) {
	const group = project.objects[groupId];
	if (group?.isa !== 'XCVersionGroup') {
		throw new Error('This is not a versioned model.');
	}
	const doc = new Doc(project.text);
	for (const [phaseId, phase] of Object.entries(project.objects)) {
		for (const fileId of phase.isa?.endsWith('BuildPhase') ? (phase.files ?? []) : []) {
			if (project.objects[fileId]?.fileRef === groupId) {
				doc.listRemove(phaseId, ['files'], fileId);
				doc.removeObject(fileId);
			}
		}
	}
	doc.listRemove(project.parents.get(groupId), ['children'], groupId);
	(group.children ?? []).forEach(child => doc.removeObject(child));
	doc.removeObject(groupId);
	return { text: doc.text };
}

/**
 * Brings the versions of a model in step with the folder: references for new `X.xcdatamodel` folders, none for folders
 * that are gone, and `currentVersion` as `.xccurrentversion` says (`current`), else the one it had, else the first.
 */
function reconcile(project, groupId, { versions, current }) {
	const group = project.objects[groupId];
	if (group?.isa !== 'XCVersionGroup') {
		throw new Error('This is not a versioned model.');
	}
	versions.forEach(version => checkName(version, '.xcdatamodel'));
	const doc = new Doc(project.text);
	const labels = new Map();
	const ids = new Map();
	for (const id of group.children ?? []) {
		const name = project.objects[id]?.path;
		if (versions.includes(name)) {
			ids.set(name, id);
		} else {
			doc.listRemove(groupId, ['children'], id);
			doc.removeObject(id);
		}
	}
	for (const name of versions.filter(version => !ids.has(version))) {
		const id = doc.id(`${groupId}:${name}`);
		labels.set(id, name);
		doc.addObject(id, { isa: 'PBXFileReference', lastKnownFileType: 'wrapper.xcdatamodel', path: name, sourceTree: '<group>' }, labels);
		doc.listAdd(groupId, ['children'], `${id} /* ${name} */`);
		ids.set(name, id);
	}
	const kept = project.objects[group.currentVersion]?.path;
	const name = versions.includes(current) ? current : versions.includes(kept) ? kept : versions[0];
	if (name && ids.get(name) !== group.currentVersion) {
		const span = doc.locate(groupId, ['currentVersion']);
		doc.splice(span.start, span.end, `${ids.get(name)} /* ${name} */`);
	}
	return { text: doc.text, changed: doc.text !== project.text };
}

/** Makes `targetIds` (and only them) compile the model: a build entry in each Sources phase. */
function setMembership(project, groupId, targetIds) {
	const doc = new Doc(project.text);
	const model = project.objects[groupId]?.path ?? '';
	const labels = new Map();
	for (const target of project.targets.filter(entry => entry.isa === 'PBXNativeTarget')) {
		const phase = sourcesOf(project, target.id);
		const have = phase && (project.objects[phase].files ?? []).find(id => project.objects[id]?.fileRef === groupId);
		if (targetIds.includes(target.id) && phase && !have) {
			const build = doc.id(`${groupId}:build:${target.id}`);
			labels.set(build, `${model} in Sources`);
			doc.addObject(build, { isa: 'PBXBuildFile', fileRef: groupId }, labels);
			doc.listAdd(phase, ['files'], `${build} /* ${model} in Sources */`);
		} else if (!targetIds.includes(target.id) && have) {
			doc.listRemove(phase, ['files'], have);
			doc.removeObject(have);
		}
	}
	return { text: doc.text };
}

module.exports = { addModel, addVersion, setCurrent, removeModel, reconcile, setMembership };
