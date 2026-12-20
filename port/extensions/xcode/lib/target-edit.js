'use strict';
// Duplicate Target and Rename Target as text edits of project.pbxproj. Sources are shared by a duplicate (the same
// references and folders), so deleting the copy leaves them alone.
const path = require('node:path');
const { Doc, entry } = require('./pbxtext');
const { quote } = require('./plist');
const { checkName, PlanError } = require('./target-new');

function comment(text, id) {
	const marker = `${id} /* `;
	const at = text.indexOf(marker);
	const start = at + marker.length;
	const end = text.indexOf(' */', start);
	return at < 0 || end < 0 || text.slice(start, end).includes('\n') ? undefined : text.slice(start, end);
}

function native(project, targetId) {
	const target = project.objects[targetId];
	if (target?.isa !== 'PBXNativeTarget') {
		throw new PlanError('Choose a target of the project.');
	}
	return target;
}

const productOf = (project, target) => (target.productReference ? project.objects[target.productReference]?.path : undefined);

/** The copy gets its own configurations, phases, build files, dependencies and product; sources and folders are shared. */
function duplicateTarget(project, targetId, newName) {
	const source = native(project, targetId);
	checkName(project, newName);
	const doc = new Doc(project.text);
	const { objects } = project;
	const map = new Map();
	const fresh = old => {
		if (!map.has(old)) {
			map.set(old, doc.id(`${newName}:copy:${old}`));
		}
		return map.get(old);
	};
	const labels = new Map();
	const rename = text => (text ?? '').replaceAll(source.name, newName);
	const productPath = productOf(project, source);
	const newProduct = productPath ? productPath.replace(source.name, newName) : undefined;
	const copy = (oldId, edit = value => value) => {
		const id = fresh(oldId);
		const clone = JSON.parse(JSON.stringify(objects[oldId]));
		const mapped = value => (typeof value === 'string' ? (map.has(value) ? map.get(value) : value) : Array.isArray(value) ? value.map(mapped) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, mapped(inner)])) : value);
		return { id, object: edit(mapped(clone)), label: rename(comment(project.text, oldId)) };
	};
	const placed = [];
	const add = (oldId, edit) => {
		const item = copy(oldId, edit);
		labels.set(item.id, item.label);
		placed.push(item);
	};
	// Fresh ids first, so every reference inside the clones is mapped.
	const configs = objects[source.buildConfigurationList]?.buildConfigurations ?? [];
	[targetId, source.buildConfigurationList, ...configs, ...(source.buildPhases ?? []), source.productReference].forEach(id => id && fresh(id));
	for (const phase of source.buildPhases ?? []) {
		(objects[phase]?.files ?? []).forEach(fresh);
	}
	for (const dependency of source.dependencies ?? []) {
		fresh(dependency);
		fresh(objects[dependency]?.targetProxy);
	}
	for (const root of source.fileSystemSynchronizedGroups ?? []) {
		for (const set of objects[root]?.exceptions ?? []) {
			if (objects[set]?.target === targetId) {
				fresh(set);
			}
		}
	}
	map.set(targetId, fresh(targetId));
	for (const id of configs) {
		add(id, object => {
			const bundle = object.buildSettings?.PRODUCT_BUNDLE_IDENTIFIER;
			if (typeof bundle === 'string') {
				object.buildSettings.PRODUCT_BUNDLE_IDENTIFIER = `${bundle}-copy`;
			}
			return object;
		});
		labels.set(map.get(id), objects[id].name);
	}
	add(source.buildConfigurationList);
	labels.set(map.get(source.buildConfigurationList), `Build configuration list for PBXNativeTarget "${newName}"`);
	for (const phase of source.buildPhases ?? []) {
		for (const file of objects[phase]?.files ?? []) {
			add(file);
		}
		add(phase);
	}
	for (const dependency of source.dependencies ?? []) {
		add(objects[dependency].targetProxy);
		add(dependency);
	}
	if (source.productReference) {
		add(source.productReference, object => ({ ...object, path: newProduct }));
		labels.set(map.get(source.productReference), newProduct);
	}
	for (const root of source.fileSystemSynchronizedGroups ?? []) {
		for (const set of objects[root]?.exceptions ?? []) {
			if (objects[set]?.target === targetId) {
				add(set);
				labels.set(map.get(set), `Exceptions for "${path.basename(project.paths.get(root) ?? '')}" folder in "${newName}" target`);
			}
		}
	}
	add(targetId, object => ({ ...object, name: newName, productName: object.productName === source.name ? newName : object.productName }));
	labels.set(map.get(targetId), newName);
	for (const id of [project.rootId, ...(source.fileSystemSynchronizedGroups ?? []), ...(source.buildPhases ?? []).flatMap(phase => objects[phase]?.files ?? []).map(file => objects[file]?.fileRef), ...(source.dependencies ?? []).map(dep => objects[dep]?.target)].filter(Boolean)) {
		if (!labels.has(id)) {
			labels.set(id, comment(project.text, id));
		}
	}
	for (const item of placed) {
		doc.addObject(item.id, item.object, labels);
	}
	const copyId = map.get(targetId);
	for (const root of source.fileSystemSynchronizedGroups ?? []) {
		for (const set of objects[root]?.exceptions ?? []) {
			if (map.has(set)) {
				doc.listAdd(root, ['exceptions'], `${map.get(set)} /* ${labels.get(map.get(set))} */`);
			}
		}
	}
	doc.listAdd(project.rootId, ['targets'], `${copyId} /* ${newName} */`);
	if (project.root.productRefGroup && newProduct) {
		doc.listAdd(project.root.productRefGroup, ['children'], `${map.get(source.productReference)} /* ${newProduct} */`);
	}
	const attributes = project.root.attributes?.TargetAttributes?.[targetId];
	if (attributes) {
		doc.dictAdd(project.rootId, ['attributes', 'TargetAttributes'], copyId, require('./pbxtext').multi(attributes, 4, new Map(attributes.TestTargetID ? [[attributes.TestTargetID, comment(project.text, attributes.TestTargetID)]] : [])));
	}
	return { text: doc.text, targetId: copyId };
}

/** The target, its product, its proxies and the settings that name the old product take the new name. */
function renameTarget(project, targetId, newName) {
	const target = native(project, targetId);
	checkName(project, newName);
	const old = target.name;
	const { objects } = project;
	const doc = new Doc(project.text);
	const edits = [];
	const set = (id, keys, value) => {
		const span = doc.locate(id, keys);
		if (span) edits.push([span.start, span.end, quote(value)]);
	};
	set(targetId, ['name'], newName);
	if (target.productName === old) set(targetId, ['productName'], newName);
	for (const [id, object] of Object.entries(objects)) {
		if (object.isa === 'PBXContainerItemProxy' && object.remoteGlobalIDString === targetId && object.remoteInfo === old) {
			set(id, ['remoteInfo'], newName);
		}
	}
	const oldProduct = productOf(project, target);
	let newProduct;
	if (oldProduct && target.productName === old) {
		const dot = oldProduct.lastIndexOf('.');
		const stem = oldProduct.slice(0, dot === -1 ? undefined : dot);
		const prefix = stem.startsWith('lib') && !old.startsWith('lib') ? 'lib' : '';
		if (stem === `${prefix}${old}`) {
			newProduct = `${prefix}${newName}${dot === -1 ? '' : oldProduct.slice(dot)}`;
			set(target.productReference, ['path'], newProduct);
		}
	}
	for (const other of project.targets) {
		for (const config of objects[objects[other.id].buildConfigurationList]?.buildConfigurations ?? []) {
			const settings = objects[config].buildSettings ?? {};
			if (settings.TEST_TARGET_NAME === old) {
				set(config, ['buildSettings', 'TEST_TARGET_NAME'], newName);
			}
			if (oldProduct && newProduct && typeof settings.TEST_HOST === 'string') {
				for (const middle of ['/', '/Contents/MacOS/']) {
					const suffix = `/${oldProduct}${middle}${old}`;
					if (settings.TEST_HOST.endsWith(suffix)) {
						set(config, ['buildSettings', 'TEST_HOST'], `${settings.TEST_HOST.slice(0, -suffix.length)}/${newProduct}${middle}${newName}`);
					}
				}
			}
		}
	}
	let text = project.text;
	for (const [start, end, next] of edits.sort((a, b) => b[0] - a[0])) {
		text = text.slice(0, start) + next + text.slice(end);
	}
	text = text.replaceAll(`${targetId} /* ${old} */`, `${targetId} /* ${newName} */`).replaceAll(`PBXNativeTarget "${old}"`, `PBXNativeTarget "${newName}"`);
	if (oldProduct && newProduct) {
		text = text.replaceAll(` /* ${oldProduct} */`, ` /* ${newProduct} */`).replaceAll(` /* ${oldProduct} in `, ` /* ${newProduct} in `);
	}
	return { text, oldName: old, newName, oldProduct, newProduct };
}

module.exports = { duplicateTarget, renameTarget, entry };
