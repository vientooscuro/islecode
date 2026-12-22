'use strict';
// Reads the workspace: a bounded walk for names, the text of the instruction files inside the workspace, and only
// the size of everything outside it.
const fs = require('fs');
const path = require('path');
const { classify } = require('./kinds');
const { parse } = require('./markdown');
const { estimate, estimateBytes } = require('./tokens');
const { remote } = require('../../agent-workspace/lib/paths');

const SKIP = new Set(['node_modules', '.git', 'target', 'dist', 'build', 'out', 'vendor', '.venv', 'venv', '__pycache__', '.next', '.cache', 'coverage', 'DerivedData', 'Pods', '.build', 'worktrees', '.worktrees']);
const AGENT_DIRS = /(^|\/)\.(claude|agents|cursor|github|codex)(\/|$)/;
const MAX_ENTRIES = 60_000;
const MAX_READ = 512 * 1024;

const posixPath = value => value.split(path.sep).join('/');
const within = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

async function walk(root, token) {
	const files = [];
	const dirs = new Set(['']);
	const queue = [''];
	const visited = new Set();
	let count = 0;
	for (let i = 0; i < queue.length && count < MAX_ENTRIES && !token?.isCancellationRequested; i++) {
		const dir = queue[i];
		const entries = await fs.promises.readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (++count > MAX_ENTRIES) {
				break;
			}
			const rel = dir ? `${dir}/${entry.name}` : entry.name;
			let isDir = entry.isDirectory();
			if (entry.isSymbolicLink()) {
				const stat = await fs.promises.stat(path.join(root, rel)).catch(() => undefined);
				isDir = !!stat?.isDirectory();
				// Linked folders are read only where agents look, and each target once.
				if (isDir) {
					const real = await fs.promises.realpath(path.join(root, rel)).catch(() => '');
					if (!AGENT_DIRS.test(rel) || visited.has(real)) {
						dirs.add(rel);
						continue;
					}
					visited.add(real);
				}
			}
			if (isDir) {
				dirs.add(rel);
				if (!SKIP.has(entry.name)) {
					queue.push(rel);
				}
			} else {
				files.push(rel);
			}
		}
	}
	return { files, dirs };
}

async function readText(file) {
	let handle;
	try {
		// Without O_NONBLOCK, opening a named pipe waits for a writer.
		handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
		const stat = await handle.stat();
		if (!stat.isFile()) {
			return undefined;
		}
		const buffer = Buffer.alloc(Math.min(stat.size, MAX_READ));
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		return { text: buffer.toString('utf8', 0, bytesRead), bytes: stat.size };
	} catch {
		return undefined;
	} finally {
		await handle?.close();
	}
}

const expandHome = (spec, home) => (spec.startsWith('~/') ? path.join(home, spec.slice(2)) : spec);

// A file outside the workspace: listed by its size, never opened.
async function outsideFile(file, home, note, reals) {
	const stat = await fs.promises.stat(file).catch(() => undefined);
	if (!stat?.isFile()) {
		return undefined;
	}
	const real = await fs.promises.realpath(file).catch(() => file);
	reals?.add(real);
	const shown = within(file, home) ? `~/${posixPath(path.relative(home, file))}` : file;
	return { path: shown, abs: file, real, bytes: stat.size, tokens: estimateBytes(stat.size), outside: true, note };
}

async function listDir(dir, match) {
	const names = await fs.promises.readdir(dir).catch(() => []);
	return names.filter(match).sort().slice(0, 200).map(name => path.join(dir, name));
}

async function outsideLists(root, home, env) {
	const codexHome = env.CODEX_HOME || path.join(home, '.codex');
	const files = async (paths, note) => (await Promise.all(paths.map(file => outsideFile(file, home, note)))).filter(Boolean);
	const skills = async (dirs, note) => files((await Promise.all(dirs.map(dir => listDir(dir, name => !name.startsWith('.'))))).flat().map(dir => path.join(dir, 'SKILL.md')), note);

	const parents = [];
	for (let dir = path.dirname(root); dir !== path.dirname(dir) && dir !== home; dir = path.dirname(dir)) {
		parents.unshift(dir);
	}
	// Codex reads from the repository root down to the folder it starts in.
	const above = [root, ...[...parents].reverse()];
	const gitAt = above.findIndex(dir => fs.existsSync(path.join(dir, '.git')));
	const codexParents = [];
	for (const dir of gitAt > 0 ? above.slice(1, gitAt + 1).reverse() : []) {
		const override = path.join(dir, 'AGENTS.override.md');
		codexParents.push(fs.existsSync(override) ? override : path.join(dir, 'AGENTS.md'));
	}
	const codexUser = fs.existsSync(path.join(codexHome, 'AGENTS.override.md')) ? 'AGENTS.override.md' : 'AGENTS.md';

	return {
		claude: await files([
			path.join(home, '.claude/CLAUDE.md'),
			...await listDir(path.join(home, '.claude/rules'), name => name.endsWith('.md')),
		], 'user file'),
		claudeParents: await files(parents.flatMap(dir => [path.join(dir, 'CLAUDE.md'), path.join(dir, 'CLAUDE.local.md')]), 'above the workspace folder'),
		codex: await files([path.join(codexHome, codexUser)], 'user file'),
		codexParents: await files(codexParents, 'above the workspace folder'),
		copilot: await files([
			path.join(home, '.copilot/copilot-instructions.md'),
			path.join(home, '.claude/CLAUDE.md'),
		], 'user file'),
		claudeSkills: await skills([path.join(home, '.claude/skills')], 'user skill'),
		codexSkills: await skills([path.join(home, '.agents/skills'), path.join(codexHome, 'skills')], 'user skill'),
		cursorSkills: await skills([path.join(home, '.cursor/skills')], 'user skill'),
		copilotSkills: await skills([path.join(home, '.copilot/skills'), path.join(home, '.claude/skills'), path.join(home, '.agents/skills')], 'user skill'),
	};
}

// `openText` gives the unsaved text of an open document.
async function buildModel(root, { home, env = process.env, openText = () => undefined, walked, token } = {}) {
	const { files: names, dirs } = walked ?? await walk(root, token);
	const realRoot = await fs.promises.realpath(root).catch(() => root);
	const files = new Map();
	const outsideFiles = new Map();
	const queue = names.filter(rel => classify(rel));
	const queued = new Set(queue);
	for (let i = 0; i < queue.length && i < 2000 && !token?.isCancellationRequested; i++) {
		const rel = queue[i];
		const abs = path.join(root, rel);
		const real = await fs.promises.realpath(abs).catch(() => undefined);
		if (!real) {
			continue;
		}
		if (!within(real, realRoot)) {
			// A link that leaves the workspace must not bring its target's text in.
			const file = await outsideFile(abs, home, 'links outside the workspace');
			if (file) {
				files.set(rel, { ...file, path: rel, type: classify(rel) });
			}
			continue;
		}
		const open = openText(abs);
		const read = open === undefined ? await readText(abs) : { text: open, bytes: Buffer.byteLength(open) };
		if (!read) {
			continue;
		}
		const stat = await fs.promises.lstat(abs).catch(() => undefined);
		const link = stat?.isSymbolicLink() ? await fs.promises.readlink(abs) : real !== path.join(realRoot, rel) ? posixPath(path.relative(realRoot, real)) : undefined;
		const doc = parse(read.text);
		const imports = [];
		const resolved = [];
		for (const item of doc.imports) {
			// Imports are relative to the file that is really read.
			const target = path.resolve(path.dirname(abs), expandHome(item.spec, home));
			if (remote(item.spec)) {
				resolved.push({ ...item, missing: true });
				continue;
			}
			const targetReal = await fs.promises.realpath(target).catch(() => undefined);
			const stats = targetReal && await fs.promises.stat(target).catch(() => undefined);
			if (!stats?.isFile()) {
				resolved.push({ ...item, missing: true });
				continue;
			}
			if (within(target, root) && within(targetReal, realRoot)) {
				const key = posixPath(path.relative(root, target));
				imports.push(key);
				resolved.push({ ...item, target: key });
				if (!queued.has(key)) {
					queued.add(key);
					queue.push(key);
				}
			} else {
				const file = await outsideFile(target, home, `imported by ${rel}, outside the workspace`);
				outsideFiles.set(file.path, file);
				imports.push(file.path);
				resolved.push({ ...item, target: file.path });
			}
		}
		files.set(rel, {
			path: rel, abs, real, link, type: classify(rel), bytes: read.bytes, tokens: estimate(read.text),
			text: read.text, doc, front: doc.front.entries, imports, resolved,
		});
	}
	return { root, names, dirs, files, outsideFiles, outside: await outsideLists(root, home, env) };
}

module.exports = { buildModel, walk, readText, within, posixPath, MAX_READ };
