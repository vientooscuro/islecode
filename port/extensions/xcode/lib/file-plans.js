'use strict';
// What a file operation means for project.pbxproj, as a sequence of sweetpad CLI calls (`ctx.cli`) and, for a rename, one
// text edit (`ctx.editText`). `ctx.project` is the model read before the edit; ids it holds stay valid while the plan runs,
// except groups the CLI prunes when their last file leaves, so removals come last.
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { load } = require('./pbxproj');
const { renameReference, renameExceptions } = require('./pbxrename');
const { referenceId, destinations, moveToGroup } = require('./group-move');

const posix = path.posix;

const SOURCES = ['sourcecode.swift', 'sources'];
const KINDS = {
	swift: SOURCES,
	m: ['sourcecode.c.objc', 'sources'],
	mm: ['sourcecode.cpp.objcpp', 'sources'],
	c: ['sourcecode.c.c', 'sources'],
	cpp: ['sourcecode.cpp.cpp', 'sources'],
	cc: ['sourcecode.cpp.cpp', 'sources'],
	metal: ['sourcecode.metal', 'sources'],
	h: ['sourcecode.c.h', 'headers'],
	hpp: ['sourcecode.cpp.h', 'headers'],
	xcassets: ['folder.assetcatalog', 'resources'],
	xcstrings: ['text.json.xcstrings', 'resources'],
	storyboard: ['file.storyboard', 'resources'],
	xib: ['file.xib', 'resources'],
	xcmappingmodel: ['wrapper.xcmappingmodel', 'sources'],
	xctestplan: ['text', null],
	json: ['text.json', 'resources'],
	png: ['image.png', 'resources'],
	plist: ['text.plist.xml', null],
	entitlements: ['text.plist.entitlements', null],
	xcconfig: ['text.xcconfig', null],
	pch: ['sourcecode.c.h', null],
	md: ['net.daringfireball.markdown', null],
	txt: ['text', null],
};

/** The file type Xcode records and the build phase a file joins; a phase of null means "referenced, not built". */
function classify(file) {
	const [type, phase] = KINDS[posix.extname(file).slice(1).toLowerCase()] ?? [undefined, 'resources'];
	return { type, phase };
}

const rel = (project, file) => posix.relative(project.dir, file);
const buildable = project => project.targets.filter(target => target.isa === 'PBXNativeTarget');

function pick(project, names) {
	const wanted = new Set(names);
	return buildable(project).filter(target => wanted.has(target.name));
}

/** Targets that build the siblings of `file` in its group: the usual answer for "which targets?". */
function suggestTargets(project, file) {
	const { phase } = classify(file);
	const hit = project.groupFor(posix.dirname(file));
	const counts = new Map();
	for (const node of hit && hit.rest.length === 0 ? project.children(hit.group.id) : []) {
		if (node.kind === 'file' && classify(node.path ?? '').phase === phase) {
			for (const member of project.members.get(node.id) ?? []) {
				counts.set(member.name, (counts.get(member.name) ?? 0) + 1);
			}
		}
	}
	const found = [...counts].sort((a, b) => b[1] - a[1]).map(([name]) => name);
	const apps = buildable(project).filter(target => !/test/i.test(target.productType ?? ''));
	return found.length > 0 ? found : apps.length === 1 ? [apps[0].name] : [];
}

/** The targets a file may join, with whether it is a member now: a synchronized file only toggles in its folder's targets. */
function eligibleTargets(project, file) {
	const loc = project.locate(file);
	if (loc?.kind === 'synced') {
		return loc.targets.map(target => ({ name: target.name, member: target.member }));
	}
	const members = new Set((loc?.targets ?? []).map(target => target.name));
	return buildable(project).map(target => ({ name: target.name, member: members.has(target.name) }));
}

async function ensureGroup({ project, cli }, dir, made) {
	const known = made.get(dir);
	if (known) {
		return known;
	}
	const hit = project.groupFor(dir);
	if (!hit) {
		throw new Error(`${dir} is outside the groups of ${project.name}`);
	}
	let id = hit.group.id;
	let current = posix.join(dir, ...hit.rest.map(() => '..'));
	for (const name of hit.rest) {
		current = posix.join(current, name);
		id = made.get(current) ?? (await cli(['pbxproj', 'group', 'add'], { '--parent': id, '--path': name }, [name])).address;
		made.set(current, id);
	}
	return id;
}

async function addFiles(ctx, files, targetNames) {
	const { project, cli } = ctx;
	const targets = pick(project, targetNames);
	const notes = [];
	const added = [];
	const made = new Map();
	for (const file of files) {
		const loc = project.locate(file);
		const { type, phase } = classify(file);
		if (loc?.kind === 'synced') {
			for (const target of targets) {
				const entry = loc.targets.find(candidate => candidate.name === target.name);
				if (!entry) {
					notes.push(`${posix.basename(file)} is in a synchronized folder that ${target.name} does not use`);
				} else if (!entry.member) {
					await cli(['pbxproj', 'membership', 'include'], { '--target': target.name }, [rel(project, file)]);
					added.push({ file, target: target.name });
				}
			}
			notes.push(`${posix.basename(file)} is in a synchronized folder: it is part of the project already`);
			continue;
		}
		let id = loc?.kind === 'classic' ? loc.ref.id : undefined;
		if (!id) {
			const group = await ensureGroup(ctx, posix.dirname(file), made);
			// `fileref add` answers with the existing reference when another group holds a file of the same name, so the
			// reference is added under a name no file has, and named right in the text.
			const placeholder = `rscode-new-${randomBytes(6).toString('hex')}${posix.extname(file)}`;
			const data = await cli(['pbxproj', 'fileref', 'add'], { '--group': group, ...(type ? { '--type': type } : {}) }, [placeholder]);
			id = data.refs[0].address;
			await ctx.editText(current => renameReference(load(current, project.path), id, posix.basename(file)));
		}
		const members = new Set((loc?.targets ?? []).map(target => target.name));
		for (const target of targets) {
			if (members.has(target.name)) {
				continue;
			}
			if (phase === null || (phase === 'headers' && !target.phases.has('headers'))) {
				continue;
			}
			await cli(['pbxproj', 'membership', 'add'], { '--fileref': id, '--target': target.name, '--phase': phase }, []);
			added.push({ file, target: target.name });
		}
	}
	return { added, notes };
}

async function setMembership({ project, cli }, file, targetNames) {
	const loc = project.locate(file);
	if (loc?.kind === 'synced') {
		for (const target of loc.targets) {
			const want = targetNames.includes(target.name);
			if (want !== target.member) {
				await cli(['pbxproj', 'membership', want ? 'include' : 'exclude'], { '--target': target.name }, [rel(project, file)]);
			}
		}
		return { referenceRemoved: false };
	}
	if (loc?.kind !== 'classic') {
		throw new Error(`${posix.basename(file)} is not in the project`);
	}
	const current = new Set(loc.targets.map(target => target.name));
	const { phase } = classify(file);
	for (const target of pick(project, targetNames).filter(candidate => !current.has(candidate.name))) {
		if (phase === null) {
			throw new Error(`${posix.basename(file)} is not built by any target`);
		}
		await cli(['pbxproj', 'membership', 'add'], { '--fileref': loc.ref.id, '--target': target.name, '--phase': phase }, []);
	}
	for (const name of [...current].filter(name => !targetNames.includes(name))) {
		await cli(['pbxproj', 'membership', 'remove'], { '--target': name }, [rel(project, file)]);
	}
	// The CLI drops the reference with the last build entry.
	return { referenceRemoved: current.size > 0 && pick(project, targetNames).length === 0 };
}

function isMissing(error) {
	return /no object|not found|no group/i.test(error.message);
}

async function removeFile({ project, cli }, loc) {
	const file = loc.ref.path;
	for (const target of loc.targets) {
		await cli(['pbxproj', 'membership', 'remove'], { '--target': target.name }, [rel(project, file)]);
	}
	if (loc.targets.length === 0) {
		await cli(['pbxproj', 'fileref', 'remove'], {}, [loc.ref.id]);
	}
}

async function removeGroup(ctx, node) {
	const { project, cli } = ctx;
	for (const child of project.children(node.id)) {
		if (child.kind === 'file' && child.path) {
			const loc = project.locate(child.path);
			if (loc?.kind === 'classic') {
				await removeFile(ctx, loc);
			}
		} else if (child.kind === 'group') {
			await removeGroup(ctx, child);
		}
	}
	await cli(['pbxproj', 'group', 'remove'], {}, [node.id]).catch(error => {
		if (!isMissing(error)) {
			throw error;
		}
	});
}

async function removeReference(ctx, file) {
	const { project, cli } = ctx;
	const loc = project.locate(file);
	if (loc?.kind === 'classic') {
		return removeFile(ctx, loc);
	}
	if (loc?.kind === 'group') {
		return removeGroup(ctx, loc.group);
	}
	if (loc?.kind === 'synced' && loc.rel === '') {
		for (const target of loc.targets) {
			await cli(['pbxproj', 'folder', 'remove'], { '--target': target.name }, [rel(project, file)]);
		}
		return undefined;
	}
	throw new Error(loc ? 'A file in a synchronized folder has no reference of its own. Move it to the Trash instead.' : `${posix.basename(file)} is not in the project`);
}

async function renameFile(ctx, from, to) {
	const { project, editText } = ctx;
	if (posix.dirname(from) !== posix.dirname(to)) {
		return moveFile(ctx, from, to);
	}
	const loc = project.locate(from);
	const name = posix.basename(to);
	if (loc?.kind === 'classic') {
		await editText(() => renameReference(project, loc.ref.id, name));
	} else if (loc?.kind === 'group') {
		await editText(() => renameReference(project, loc.group.id, name));
	} else if (loc?.kind === 'synced' && loc.rel === '') {
		await editText(() => renameReference(project, loc.root.id, name));
	} else if (loc?.kind === 'synced') {
		await editText(() => renameExceptions(project, loc.root.id, loc.rel, posix.join(posix.dirname(loc.rel), name)));
	}
}

async function moveFile(ctx, from, to) {
	let { project } = ctx;
	const loc = project.locate(from);
	if (!loc) throw new Error(`${posix.basename(from)} is no longer in the project.`);
	const destination = project.locate(to);
	if (loc.kind === 'synced' && loc.rel !== '') {
		if (destination?.kind !== 'synced' || destination.root.id !== loc.root.id || !destination.rel) {
			throw new Error('Moving out of a synchronized folder can change target membership. Update the project in Xcode.');
		}
		const root = project.synced.find(entry => entry.id === loc.root.id);
		const next = renameExceptions(project, loc.root.id, loc.rel, destination.rel);
		const after = load(next, project.path).synced.find(entry => entry.id === root.id);
		for (const [target, entries] of root.exceptions) {
			for (const item of entries) {
				if (item === destination.rel || item.startsWith(`${destination.rel}/`)) {
					throw new Error('The destination already has synchronized folder exceptions.');
				}
				const expected = item === loc.rel || item.startsWith(`${loc.rel}/`) ? destination.rel + item.slice(loc.rel.length) : item;
				if (!after.exceptions.get(target)?.has(expected)) throw new Error('Could not move synchronized folder exceptions safely.');
			}
		}
		if (next !== project.text) await ctx.editText(() => next);
		return;
	}
	if (project.synced.some(root => root.dir === to || to.startsWith(`${root.dir}/`))) {
		throw new Error('A synchronized folder manages its own files. Update the project in Xcode.');
	}
	if (destination || to.startsWith(`${from}/`)) {
		throw new Error(`Cannot move ${posix.basename(from)} onto another project item or into itself.`);
	}
	const id = referenceId(project, loc);
	if (!id) throw new Error('More than one project item uses this path. Select the reference in Xcode Project.');
	const dir = posix.dirname(to);
	const target = await ensureGroup(ctx, dir, new Map());
	if (!project.paths.has(target)) {
		project = load(await ctx.readText(), project.path);
	}
	if (project.paths.get(target) !== dir || referenceId(project, project.locate(dir)) !== target) {
		throw new Error(`Cannot identify a unique destination group for ${dir}.`);
	}
	await moveToGroup({ ...ctx, project }, id, target, to);
}

/** A file or folder was deleted on disk: drop its reference, or the exceptions that named it. */
async function forgetFile(ctx, file) {
	const { project, cli } = ctx;
	const loc = project.locate(file);
	if (loc?.kind === 'classic' || loc?.kind === 'group' || (loc?.kind === 'synced' && loc.rel === '')) {
		return removeReference(ctx, file);
	}
	if (loc?.kind === 'synced') {
		for (const root of project.synced.filter(entry => entry.id === loc.root.id)) {
			for (const [targetId, entries] of root.exceptions) {
				const target = project.targets.find(candidate => candidate.id === targetId);
				for (const entry of [...entries].filter(item => item === loc.rel || item.startsWith(`${loc.rel}/`))) {
					await cli(['pbxproj', 'membership', 'include'], { '--target': target.name }, [rel(project, posix.join(root.dir, entry))]);
				}
			}
		}
	}
	return undefined;
}

module.exports = { classify, suggestTargets, eligibleTargets, addFiles, setMembership, removeReference, renameFile, moveFile, forgetFile, referenceId, destinations, moveToGroup };
