'use strict';
// The schemes Xcode's menu shows, for every workspace and project of the window: the last `xcodebuild -list` of each
// container, its scheme files, and what the user hid or ordered in Manage Schemes (xcschememanagement.plist). Only
// `xcodebuild -list` names the schemes of Swift packages, and it may take many seconds, so it never runs for a container
// that is not selected.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { insideWorkspace } = require('./safe');
const { projectsOf } = require('./xcworkspace');
const plist = require('./xmlplist');

const CACHE = 'rscode.xcode.schemeLists';
const RECENT = 'rscode.xcode.recentSchemes';
const LIMIT = 2 * 1024 * 1024;
const FILE = /^(.+)\.xcscheme(?:_\^#(\w+)#\^_)?$/;

const sharedDir = owner => path.join(owner, 'xcshareddata', 'xcschemes');
const userDir = owner => path.join(owner, 'xcuserdata', `${os.userInfo().username}.xcuserdatad`, 'xcschemes');
const managementFile = owner => path.join(userDir(owner), 'xcschememanagement.plist');

async function readInside(file, folders) {
	const stat = await fs.lstat(file).catch(() => undefined);
	if (stat?.isFile() && stat.size <= LIMIT && await insideWorkspace(file, folders)) return fs.readFile(file, 'utf8');
}

/** The projects a workspace shows, CocoaPods' too, or the project itself. */
async function ownersOf(container, folders) {
	if (container.kind === 'project') return [container.path];
	const text = await readInside(path.join(container.path, 'contents.xcworkspacedata'), folders);
	return [container.path, ...new Set(projectsOf(text ?? '', container.path))];
}

/** What Manage Schemes in Xcode keeps for the user in one project or workspace, by scheme name. */
async function management(owner, folders) {
	const states = new Map();
	try {
		const text = await readInside(managementFile(owner), folders);
		const saved = text && plist.toJs(plist.parse(text).root).SchemeUserState;
		for (const [key, value] of Object.entries(saved ?? {})) {
			const name = FILE.exec(key)?.[1];
			if (name) states.set(name, { key, hidden: value?.isShown === false, order: Number(value?.orderHint ?? NaN) });
		}
	} catch {
		// A file Xcode itself would replace hides nothing.
	}
	return states;
}

async function filesIn(dir, folders) {
	if (!await insideWorkspace(dir, folders)) return [];
	const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
	return entries.filter(entry => entry.isFile() && entry.name.endsWith('.xcscheme')).map(entry => entry.name.slice(0, -'.xcscheme'.length));
}

async function readOwner(owner, folders) {
	const [states, shared, user] = await Promise.all([management(owner, folders), filesIn(sharedDir(owner), folders), filesIn(userDir(owner), folders)]);
	return { path: owner, states, shared, user };
}

async function readOwners(container, folders) {
	return Promise.all((await ownersOf(container, folders)).map(owner => readOwner(owner, folders)));
}

/** The names of `listed` and of the scheme files that Xcode's menu shows, in its order. */
function shown(owners, listed, keep) {
	const names = new Set(listed);
	const hidden = new Set();
	const visible = new Set();
	const order = new Map();
	for (const { states, shared, user } of owners) {
		for (const name of [...shared, ...user]) {
			names.add(name);
			if (!states.get(name)?.hidden) visible.add(name);
		}
		for (const [name, state] of states) {
			if (state.hidden) {
				hidden.add(name);
				continue;
			}
			if (!Number.isNaN(state.order)) order.set(name, Math.min(state.order, order.get(name) ?? Infinity));
		}
	}
	const rank = name => order.get(name) ?? Infinity;
	return [...names].filter(name => name === keep || !hidden.has(name) || visible.has(name))
		.sort((a, b) => (rank(a) === rank(b) ? a.localeCompare(b) : rank(a) - rank(b)));
}

/** Schemes Xcode made for a target without writing a file: known to Manage Schemes, named as the target. */
function autocreated(owner, project) {
	const files = new Set([...owner.shared, ...owner.user]);
	return (project?.targets ?? []).filter(target => owner.states.has(target.name) && !files.has(target.name));
}

const state = env => env.context?.workspaceState;
const cached = (env, container) => state(env)?.get(CACHE)?.[container.path];

function remember(env, container, { schemes, configurations }) {
	const lists = state(env)?.get(CACHE) ?? {};
	const next = { schemes, configurations };
	if (JSON.stringify(lists[container.path]) !== JSON.stringify(next)) return state(env)?.update(CACHE, { ...lists, [container.path]: next });
}

/** A workspace, or a project no workspace of the window shows, besides the selected one. */
async function otherContainers(env, folders) {
	const workspaces = [env.container, ...env.containers].filter(container => container?.kind === 'workspace');
	const inside = new Set((await Promise.all(workspaces.map(container => ownersOf(container, folders)))).flat());
	return env.containers.filter(container => container.path !== env.container?.path && (container.kind === 'workspace' || !inside.has(container.path)));
}

/** { container, schemes } for the selected container, then the others that have schemes. */
async function groups(env, listed, keep, folders, alone) {
	const own = async (container, names, active) => ({ container, schemes: shown(await readOwners(container, folders), names, active) });
	const others = alone ? [] : await otherContainers(env, folders);
	const [first, ...rest] = await Promise.all([own(env.container, listed, keep), ...others.map(async container => {
		const owners = await readOwners(container, folders);
		const names = cached(env, container)?.schemes ?? (await Promise.all(owners.map(async owner => (
			owner.states.size && owner.path.endsWith('.xcodeproj') && !/\/Pods\//.test(owner.path)
				? autocreated(owner, (await require('../tree').projects(env).get(owner.path)).project).map(target => target.name) : []
		)))).flat();
		return { container, schemes: shown(owners, names) };
	})]);
	return [first, ...rest.filter(group => group.schemes.length)];
}

const recent = env => state(env)?.get(RECENT) ?? [];

function useRecent(env, container, scheme) {
	const rest = recent(env).filter(item => item.container !== container || item.scheme !== scheme);
	return state(env)?.update(RECENT, [{ container, scheme }, ...rest].slice(0, 3));
}

const clearRecent = env => state(env)?.update(RECENT, undefined);

module.exports = { FILE, sharedDir, userDir, managementFile, readInside, readOwners, autocreated, shown, groups, cached, remember, recent, useRecent, clearRecent };
