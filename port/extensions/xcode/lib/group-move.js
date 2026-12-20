'use strict';
// A navigator move changes a single parent. An Explorer move also changes which paths every reference
// under the moved directory must resolve to, even if those references live elsewhere in the navigator.
const { posix } = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { load } = require('./pbxproj');
const { renameReference } = require('./pbxrename');
const { locateValue } = require('./pbxtext');
const { quote } = require('./plist');
const { projectPath } = require('./safe');

const folded = name => name.normalize().toLowerCase();
const group = (project, id) => project.objects[id]?.isa === 'PBXGroup' && id !== project.root.productRefGroup;

/** A filesystem selection cannot disambiguate two references to the same directory or file. */
function referenceId(project, loc) {
	const node = loc?.kind === 'synced' ? (loc.rel === '' ? loc.root : undefined) : loc?.ref ?? loc?.group;
	if (!node?.path) return;
	for (const [id, path] of project.paths) {
		if (id !== node.id && path === node.path && (project.objects[id].path !== undefined || id === project.mainGroup)) return;
	}
	return node.id;
}

/** Use object IDs throughout: multiple pathless groups can organize the same directory. */
function destinations(project, id, movedTo) {
	const parent = project.parents.get(id);
	if (!project.paths.get(id) || !group(project, parent) || id === project.root.productRefGroup || id === project.mainGroup) {
		return [];
	}
	const object = project.objects[id];
	const name = movedTo && (!object.name || object.name === posix.basename(object.path ?? '')) ? posix.basename(movedTo) : project.node(id).name;
	if (!name || object.isa === 'PBXReferenceProxy') return [];
	const key = folded(name);
	const path = movedTo ?? project.paths.get(id);
	const conflicts = child => child.id !== id && (folded(child.name) === key || (object.path && child.own && child.path === path));

	const seen = new Set();
	const repeated = new Set();
	for (const entry of Object.values(project.objects)) {
		if (!Array.isArray(entry.children)) continue;
		for (const child of entry.children) {
			if (seen.has(child)) repeated.add(child);
			seen.add(child);
		}
	}
	if (repeated.has(id) || repeated.has(parent)) return [];

	// Project.paths is in navigator order. Stop at the source to exclude the entire subtree,
	// and at Products, synchronized folders, localized variants and version groups.
	const routes = new Map();
	const items = [];
	for (const [target, directory] of project.paths) {
		const ancestor = project.parents.get(target);
		if (target === id || repeated.has(target) || !directory || !group(project, target) || (ancestor && !routes.has(ancestor))) continue;
		const label = project.node(target).name;
		const route = routes.get(ancestor);
		routes.set(target, route ? `${route} / ${label}` : label);
		if (target === parent && !movedTo) continue;
		if (project.children(target).some(conflicts)) continue;
		items.push({ id: target, label, description: route ?? 'Project Root' });
	}
	return items;
}

function remap(path, from, to) {
	return to && (path === from || path?.startsWith(`${from}/`)) ? to + path.slice(from.length) : path;
}

// These references are separate from the navigator: changing PBXFileReference alone would
// leave the target's Info.plist or a local Swift package pointing at the old directory.
const SUPPORT = /^(INFOPLIST_FILE|CODE_SIGN_ENTITLEMENTS|SWIFT_OBJC_BRIDGING_HEADER|GCC_PREFIX_HEADER)(?:\[|$)/;
const ROOT = /^\$(?:\((?:SRCROOT|PROJECT_DIR)\)|\{(?:SRCROOT|PROJECT_DIR)\})\//;

function relatedPaths(current, from, to, set) {
	for (const [key, object] of Object.entries(current.objects)) {
		if (object.isa !== 'XCLocalSwiftPackageReference' && object.isa !== 'XCBuildConfiguration') continue;
		const settings = object.isa === 'XCBuildConfiguration';
		const paths = settings ? object.buildSettings : { relativePath: object.relativePath };
		for (const [field, value] of Object.entries(paths ?? {})) {
			if (typeof value !== 'string' || (settings && !SUPPORT.test(field))) continue;
			const prefix = settings ? value.match(ROOT)?.[0] ?? '' : '';
			const raw = value.slice(prefix.length);
			const path = projectPath(raw, current.dir);
			const next = remap(path, from, to);
			if (next !== path) {
				set(key, settings ? ['buildSettings', field] : [field], prefix + (posix.isAbsolute(raw) ? next : posix.relative(current.dir, next)));
			}
		}
	}
}

function rebase(before, current, id, to) {
	const from = before.paths.get(id);
	if (posix.basename(from) !== posix.basename(to)) {
		current = load(renameReference(current, id, posix.basename(to)), current.path);
	}
	const edits = [];
	function set(key, fields, value) {
		const location = locateValue(current.text, current.spans, key, fields);
		if (!location) throw new Error(`Cannot safely update ${fields.join('.')} in the project.`);
		edits.push({ ...location, value: quote(value) });
	}
	for (const [key, path] of before.paths) {
		if (!path) continue;
		const entry = current.objects[key];
		const parent = current.parents.get(key);
		const base = parent ? remap(before.paths.get(parent), from, to) : current.dir;
		const expected = remap(path, from, to);
		if (current.resolve(entry, base) === expected) continue;
		const anchor = entry.sourceTree === 'SOURCE_ROOT' ? current.dir : base;
		const raw = posix.isAbsolute(entry.path) ? expected : posix.relative(anchor, expected) || '.';
		set(key, ['path'], raw);
	}
	relatedPaths(current, from, to, set);
	let at = 0;
	const parts = [];
	for (const { start, end, value } of edits.sort((a, b) => a.start - b.start)) {
		parts.push(current.text.slice(at, start), value);
		at = end;
	}
	parts.push(current.text.slice(at));
	return parts.join('');
}

/** Throw inside the guarded edit so a partial move (including new parent groups) rolls back as one. */
function verify(before, after, id, target, movedTo) {
	const parent = before.parents.get(id);
	const roots = new Map(before.synced.map(root => [root.id, { ...root, dir: remap(root.dir, before.paths.get(id), movedTo) }]));
	if (after.parents.get(id) !== target || !isDeepStrictEqual(before.members, after.members) || !isDeepStrictEqual(before.targets, after.targets)
		|| !isDeepStrictEqual(roots, new Map(after.synced.map(root => [root.id, root])))) {
		throw new Error('The move would change the wrong reference or its target membership.');
	}
	if (parent !== target) {
		const left = before.objects[parent].children.filter(child => child !== id);
		const right = [...(before.objects[target].children ?? []), id];
		if (!isDeepStrictEqual(left, after.objects[parent]?.children) || !isDeepStrictEqual(right, after.objects[target]?.children)) {
			throw new Error('The move would change the order of other project items.');
		}
	}
	for (const [key, path] of before.paths) {
		if (!after.paths.has(key) || after.paths.get(key) !== remap(path, before.paths.get(id), movedTo)) {
			throw new Error(`The move would break the reference to ${before.node(key).name}.`);
		}
	}
}

async function moveToGroup(ctx, id, target, movedTo) {
	const { project } = ctx;
	if (!destinations(project, id, movedTo).some(item => item.id === target)) {
		throw new Error('Choose a different project group outside the selection without an item of the same name.');
	}
	if (movedTo) {
		const occupied = new Set(project.paths.values());
		for (const path of occupied) {
			const next = remap(path, project.paths.get(id), movedTo);
			if (next !== path && occupied.has(next)) throw new Error(`The project already has a reference to ${next}.`);
		}
	}
	if (project.parents.get(id) !== target) {
		await ctx.cli(['pbxproj', 'group', 'move'], { '--to': target }, [id]);
	}
	if (movedTo) {
		await ctx.editText(text => {
			const next = rebase(project, load(text, project.path), id, movedTo);
			verify(project, load(next, project.path), id, target, movedTo);
			return next;
		});
	} else {
		verify(project, load(await ctx.readText(), project.path), id, target);
	}
}

module.exports = { referenceId, destinations, moveToGroup };
