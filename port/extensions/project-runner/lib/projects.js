'use strict';

const { basename, dirname, isAbsolute, join, relative, sep } = require('node:path');

// Other people's code and build output, as clean_build.rs never enters them.
const SKIPPED = new Set(['node_modules', 'target', 'build', 'builds', '_build', 'out', 'dist', 'bin', 'obj', 'vendor', 'third_party', 'venv', 'site-packages', 'Pods', 'Carthage', 'SourcePackages', 'DerivedData', 'zig-out', '__pycache__']);
const MAX_CHILDREN = 200;

const skipped = name => name.startsWith('.') || name.startsWith('cmake-build-') || SKIPPED.has(name) || /\.(xcodeproj|xcworkspace)$/.test(name);
const MAKEFILES = ['GNUmakefile', 'makefile', 'Makefile'];
/** Run by node when package.json names nothing. */
const NODE_ENTRIES = ['index.js', 'server.js'];
const DOTNET = /\.(sln|slnx|csproj|fsproj|vbproj)$/;

function json(text) {
	try { return JSON.parse(text) ?? {}; } catch { return {}; }
}

/** The kind of the project whose marker is in `dir`: a language's own tool wins over package.json, both over make. */
async function detect(fs, dir, forced) {
	const files = (await fs.list(dir)).filter(entry => !entry.isDirectory()).map(entry => entry.name);
	const has = (...names) => names.some(name => files.includes(name));
	const read = name => fs.read(join(dir, name));
	const manifest = has('package.json') ? json(await read('package.json')) : undefined;
	const runnable = manifest && Boolean(manifest.main || has(...NODE_ENTRIES) || ['build', 'start', 'dev'].some(name => manifest.scripts?.[name]));
	const checks = [
		['cargo', () => has('Cargo.toml')],
		['swift', () => has('Package.swift')],
		['go', () => has('go.mod')],
		['dotnet', () => files.some(name => DOTNET.test(name))],
		['gradle', () => has('build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts')],
		['maven', () => has('pom.xml')],
		['flutter', async () => has('pubspec.yaml') && (await read('pubspec.yaml')).includes('sdk: flutter')],
		['zig', () => has('build.zig')],
		['cmake', () => has('CMakeLists.txt')],
		['node', () => runnable],
		['python', () => has('pyproject.toml', 'setup.py', 'requirements.txt', 'Pipfile', 'manage.py')],
		['make', () => has(...MAKEFILES)],
		// Scripts with no manifest run, but a stray one is not a project beside a real one.
		['python', () => has('main.py', '__main__.py'), true],
		// A package.json of tooling only.
		['node', () => manifest, true],
	];
	for (const [kind, check, weak = false] of checks) {
		if ((!forced || kind === forced) && await check()) return { kind, dir, files, name: basename(dir), weak };
	}
}

function inside(root, path) {
	const rest = relative(root, path);
	return !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep);
}

/** The nearest project above `file`, down from its workspace folder and never inside a dependency. */
async function nearest(fs, root, file) {
	const levels = [root];
	for (const name of relative(root, dirname(file)).split(sep).filter(Boolean)) {
		if (skipped(name)) break;
		levels.push(join(levels.at(-1), name));
	}
	let fallback;
	for (const dir of levels.reverse()) {
		const project = await detect(fs, dir);
		if (project && !project.weak) return { ...project, folder: root };
		fallback ??= project;
	}
	return fallback && { ...fallback, folder: root };
}

/** The workspace folders and their direct children. */
async function candidates(fs, roots) {
	const found = await Promise.all(roots.map(async root => {
		const children = (await fs.list(root)).filter(entry => entry.isDirectory() && !skipped(entry.name)).map(entry => join(root, entry.name)).sort();
		const projects = await Promise.all([root, ...children.slice(0, MAX_CHILDREN)].map(async dir => {
			const project = await detect(fs, dir);
			return project && { ...project, folder: root, root: dir === root };
		}));
		return projects.filter(Boolean);
	}));
	return found.flat();
}

/**
 * The active file's project, else the only one at a root, else the only one, else the remembered one, else asked.
 * `undefined` without a project, `null` when the question is dismissed.
 */
async function select(fs, { roots, file, remembered, ask, folder, kind }) {
	if (folder) {
		const project = await detect(fs, folder, kind);
		return project && { ...project, folder: roots.find(root => inside(root, folder)) ?? folder };
	}
	const owner = file && roots.filter(root => inside(root, file)).sort((a, b) => b.length - a.length)[0];
	const active = owner && await nearest(fs, owner, file);
	if (active && !active.weak) return active;
	let all = await candidates(fs, roots);
	// Weak markers count only when there is nothing better.
	if (all.some(project => !project.weak)) all = all.filter(project => !project.weak);
	const top = all.filter(project => project.root);
	if (top.length === 1) return top[0];
	if (all.length < 2) return all[0];
	return all.find(project => project.dir === remembered) ?? await ask(all) ?? null;
}

module.exports = { detect, candidates, nearest, select, inside, MAKEFILES, NODE_ENTRIES, json };
