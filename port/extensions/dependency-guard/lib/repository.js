'use strict';
// Reads the dependency files of a repository at the base, at HEAD and in the working tree, through git.
const childProcess = require('child_process');
const path = require('path');
const { parseManifest, manifestKind, clean } = require('./manifests');
const { parseLock, LOCK_FILES } = require('./locks');
const { compareProject } = require('./compare');
const { privateRules } = require('./private');
const { readBounded, MAX_FILE } = require('./files');

const MAX_MANIFESTS = 60;

const lockNames = [...new Set(Object.values(LOCK_FILES).flat())];
const PATHSPECS = ['package.json', 'Cargo.toml', 'pyproject.toml', '*requirements*.txt', 'go.mod', 'Package.swift', 'Gemfile', 'composer.json', ...lockNames].map(
	name => `:(glob)**/${name}`,
);
const SKIPPED = /(^|\/)(node_modules|vendor|\.build|Pods|\.venv|venv)\//;

function git(cwd, args, signal) {
	return new Promise((resolve, reject) => {
		// A repository must not get to run a program of its own while it is read.
		childProcess.execFile(
			'git',
			['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit', '-c', 'core.quotepath=false', ...args],
			{ cwd, signal, maxBuffer: MAX_FILE, timeout: 15_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' } },
			(error, stdout) => (error ? reject(error) : resolve(stdout)),
		);
	});
}

const attempt = promise => promise.then(value => value.trim(), () => '');

/** The commit the branch left the default branch at, else HEAD. */
async function findBase(root) {
	const head = await attempt(git(root, ['rev-parse', '--verify', '-q', 'HEAD']));
	if (!head) {
		return { head: '', base: '' };
	}
	const remoteHead = await attempt(git(root, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']));
	for (const ref of [remoteHead, 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master']) {
		const base = ref && (await attempt(git(root, ['merge-base', 'HEAD', ref])));
		if (base) {
			return { head, base, ref: ref.replace(/^refs\/(remotes|heads)\//, '') };
		}
	}
	return { head, base: head };
}

/** Changed and new dependency files, with the path each one had at the base. */
async function changedFiles(root, base, signal) {
	const changed = new Map();
	if (base) {
		const fields = (await git(root, ['diff', '--no-ext-diff', '--no-textconv', '--name-status', '-z', '-M', base, '--', ...PATHSPECS], signal)).split('\0');
		for (let i = 0; i + 1 < fields.length; ) {
			const status = fields[i++];
			const from = fields[i++];
			const to = status.startsWith('R') || status.startsWith('C') ? fields[i++] : from;
			if (!status.startsWith('D')) {
				changed.set(to, from);
			}
		}
	}
	const listed = base ? ['-o'] : ['-o', '-c'];
	const untracked = await git(root, ['ls-files', ...listed, '--exclude-standard', '-z', '--', ...PATHSPECS], signal);
	for (const file of untracked.split('\0').filter(Boolean)) {
		changed.set(file, changed.get(file) ?? file);
	}
	return new Map([...changed].filter(([file]) => !SKIPPED.test(file)));
}

function ancestors(dir) {
	const out = [dir];
	while (dir !== '.') {
		out.push((dir = path.posix.dirname(dir)));
	}
	return out;
}

async function scanRepository(folder, { signal, home, env } = {}) {
	const root = (await git(folder, ['rev-parse', '--show-toplevel'], signal)).trim();
	const { base, head, ref } = await findBase(root);
	const changed = await changedFiles(root, base, signal);
	const problems = [];
	const unread = (file, problem) => {
		const why = { large: `is larger than ${MAX_FILE / 1024 / 1024} MB`, link: 'links out of the repository', unreadable: 'is not a readable file' }[problem];
		const note = `${clean(file)} ${why} and was not read.`;
		if (!problems.includes(note)) {
			problems.push(note);
		}
	};
	const show = new Map();
	const at = (rev, file) => {
		const key = `${rev}:${file}`;
		let content = show.get(key);
		if (!content) {
			const read = () =>
				git(root, ['show', '--no-ext-diff', '--no-textconv', key], signal).catch(error => {
					if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
						unread(file, 'large');
					}
					return undefined;
				});
			show.set(key, (content = rev ? read() : Promise.resolve(undefined)));
		}
		return content;
	};
	const works = new Map();
	const entry = file => works.get(file) ?? works.set(file, readBounded(path.join(root, file), { within: root })).get(file);
	const work = async file => {
		const found = await entry(file);
		if (found?.problem) {
			unread(file, found.problem);
		}
		return found?.text;
	};

	const parsed = new Map();
	const parse = (file, rev, text, parser) => {
		if (text === undefined) {
			return undefined;
		}
		const key = `${rev}:${file}`;
		if (!parsed.has(key)) {
			try {
				parsed.set(key, parser(text));
			} catch (error) {
				parsed.set(key, undefined);
				problems.push(`${clean(file)} could not be read${rev === 'work' ? '' : ' at an earlier commit'}.`);
			}
		}
		return parsed.get(key);
	};

	// A changed lockfile brings in the manifest beside it, or those of the folder that has none of its own.
	const manifests = new Set();
	for (const file of changed.keys()) {
		if (manifestKind(file)) {
			manifests.add(file);
		} else {
			const name = path.posix.basename(file);
			const kind = Object.keys(LOCK_FILES).find(kind => LOCK_FILES[kind].includes(name));
			const manifest = { npm: 'package.json', cargo: 'Cargo.toml', python: 'pyproject.toml', swift: 'Package.swift', ruby: 'Gemfile', php: 'composer.json' }[kind];
			const beside = manifest && path.posix.join(path.posix.dirname(file), manifest);
			if (beside && (await work(beside)) !== undefined) {
				manifests.add(beside);
			}
		}
	}

	const locks = new Map();
	async function lockOf(kind, dir) {
		for (const folderPath of ancestors(dir)) {
			for (const name of LOCK_FILES[kind]) {
				const file = path.posix.join(folderPath, name);
				// One that is there and cannot be read is still this project's lockfile, and is said.
				if ((await entry(file)) !== undefined) {
					return { file, name };
				}
			}
		}
		return undefined;
	}
	async function lockAt(rev, kind, dir) {
		for (const name of LOCK_FILES[kind]) {
			const file = path.posix.join(dir, name);
			const lock = parse(file, rev, await at(rev, file), text => parseLock(name, text));
			if (lock) {
				return lock;
			}
		}
		return undefined;
	}

	// Hosts the repository already trusted: a registry added now does not vouch for itself.
	const atBase = {
		read: async file => {
			const text = await at(base, path.relative(root, file).split(path.sep).join('/'));
			return text === undefined ? undefined : { text };
		},
		list: async folder => (base ? (await git(root, ['ls-tree', '--name-only', base, '--', `${path.relative(root, folder) || '.'}/`], signal).catch(() => '')).split('\n').map(name => path.posix.basename(name)) : []),
	};
	const dirs = [...new Set([...manifests].map(file => path.posix.dirname(file)))].filter(dir => dir !== '.');
	// Nothing to compare, nothing whose registry matters.
	const { hosts } = manifests.size ? await privateRules(root, dirs, { home, env, project: atBase }) : { hosts: new Set() };

	const result = { root, base, ref: base && base !== head ? ref : undefined, added: [], major: [], transitive: [], problems, files: [] };
	const seen = new Set();
	for (const file of [...manifests].sort().slice(0, MAX_MANIFESTS)) {
		const kind = manifestKind(file);
		const was = changed.get(file) ?? file;
		const text = await work(file);
		if (text === undefined) {
			continue;
		}
		const deps = parse(file, 'work', text, value => parseManifest(kind, value));
		if (!deps) {
			continue;
		}
		const found = await lockOf(kind, path.posix.dirname(file));
		const lock = found && parse(found.file, 'work', await work(found.file), value => parseLock(found.name, value));
		if (found && !lock && found.name === 'bun.lockb') {
			problems.push(`${clean(found.file)} is binary and was not read.`);
		}
		// A renamed project kept its lockfile beside the old path.
		const own = !found || path.posix.dirname(found.file) === path.posix.dirname(file);
		const lockDir = own ? path.posix.dirname(was) : path.posix.dirname(found.file);
		const side = async rev => ({
			deps: parse(was, rev, await at(rev, was), value => parseManifest(kind, value)),
			lock: await lockAt(rev, kind, lockDir),
		});
		const [baseSide, headSide] = [await side(base), await side(head)];
		const workSide = { deps, lock };
		if (kind === 'cargo') {
			await Promise.all([[baseSide, base], [headSide, head], [workSide, '']].map(([value, rev]) => inherit(value, path.posix.dirname(file), rev)));
		}
		const compared = compareProject({ kind, file: clean(file), lockFile: found && clean(found.file), sides: { base: baseSide, head: headSide, work: workSide }, hosts });
		result.added.push(...compared.added);
		result.major.push(...compared.major);
		// Members of a workspace share a lockfile: count what it gained once.
		for (const item of compared.transitive) {
			const id = `${item.lockFile ?? file}\0${item.key}`;
			if (!seen.has(id)) {
				seen.add(id);
				result.transitive.push(item);
			}
		}
		result.files.push(file, ...(found ? [found.file] : []));
	}

	/** `name.workspace = true` takes its source and version from the workspace's manifest. */
	async function inherit(side, dir, rev) {
		if (!side.deps?.some(dep => dep.source === 'inherit')) {
			return;
		}
		for (const folderPath of ancestors(dir)) {
			const file = path.posix.join(folderPath, 'Cargo.toml');
			const text = rev ? await at(rev, file) : await work(file);
			const shared = parse(file, rev || 'work', text, value => parseManifest('cargo', value))?.filter(dep => dep.section === 'workspace');
			if (shared?.length) {
				side.deps = side.deps.map(dep => {
					const from = dep.source === 'inherit' && shared.find(other => (other.alias ?? other.name) === dep.name);
					return from ? { ...dep, name: from.name, key: from.key, spec: from.spec, source: from.source, url: from.url, path: from.path && path.posix.join(path.posix.relative(dir, folderPath), from.path), registry: from.registry } : dep;
				});
				return;
			}
		}
	}

	return result;
}

module.exports = { scanRepository };
