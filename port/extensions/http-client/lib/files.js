'use strict';
// Reads of the workspace's files: bounded, regular files, never through a link out of the allowed folders.
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');

const ENV_FILE = 'http-client.env.json';
const PRIVATE_ENV_FILE = 'http-client.private.env.json';
const MAX_ENV = 1024 * 1024;

const inside = (child, parent) => {
	const relative = path.relative(parent, child);
	return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

function real(file) {
	try {
		return fs.realpathSync(file);
	} catch {
		return undefined;
	}
}

// Whether an already resolved path is under one of the roots.
const under = (target, roots) => roots.some(root => {
	const resolved = real(root);
	return resolved !== undefined && inside(target, resolved);
});

// Whether the file, with its links followed, is under one of the roots.
function contained(file, roots) {
	const target = real(file);
	return target !== undefined && under(target, roots);
}

// Throws for anything but a regular file within the size. The type and size are those of the open file.
function readRegular(file, maxBytes, flags = 0) {
	// O_NONBLOCK: opening a FIFO must not wait for a writer.
	const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | flags);
	try {
		const stat = fs.fstatSync(descriptor);
		if (!stat.isFile()) {
			throw new Error(`${path.basename(file)} is not a regular file.`);
		}
		if (stat.size > maxBytes) {
			throw new Error(`${path.basename(file)} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
		}
		const buffer = Buffer.alloc(stat.size);
		let read = 0;
		while (read < stat.size) {
			const count = fs.readSync(descriptor, buffer, read, stat.size - read, read);
			if (!count) {
				break;
			}
			read += count;
		}
		return buffer.subarray(0, read);
	} finally {
		fs.closeSync(descriptor);
	}
}

// The folders from the file's own up to the workspace folder that holds it, the nearest first.
function chain(directory, roots) {
	const root = roots.filter(candidate => inside(directory, candidate)).sort((a, b) => b.length - a.length)[0];
	const folders = [directory];
	for (let current = directory; root && current !== root && path.dirname(current) !== current;) {
		current = path.dirname(current);
		folders.push(current);
	}
	return folders;
}

// The text of a file of the chain, or nothing when it is absent or a link leading elsewhere.
function readNearby(file, roots, directory) {
	if (!fs.existsSync(file)) {
		return;
	}
	if (!contained(file, roots.length ? roots : [directory])) {
		throw new Error(`${path.basename(file)} links out of the workspace and was not read.`);
	}
	return readRegular(file, MAX_ENV).toString('utf8');
}

// { names, values(environment) -> Map(name -> {value, secret, source}), privateFiles, errors }
function loadEnvironments(directory, roots) {
	const layers = [];
	const privateFiles = [];
	const errors = [];
	// Farthest first, so the nearer file wins; the private one wins over the public one beside it.
	for (const folder of chain(directory, roots).reverse()) {
		for (const name of [ENV_FILE, PRIVATE_ENV_FILE]) {
			const file = path.join(folder, name);
			try {
				const text = readNearby(file, roots, directory);
				if (text === undefined) {
					continue;
				}
				const json = JSON.parse(text);
				if (!json || typeof json !== 'object' || Array.isArray(json)) {
					throw new Error(`${name} must hold an object of environments.`);
				}
				const secret = name === PRIVATE_ENV_FILE;
				if (secret) {
					privateFiles.push(file);
				}
				layers.push({ json, secret, source: name });
			} catch (error) {
				// A JSON parse error quotes the file, which may hold secrets.
				errors.push(error instanceof SyntaxError ? `${name} is not valid JSON.` : error.message);
			}
		}
	}
	const own = (object, key) => (Object.prototype.hasOwnProperty.call(object, key) && object[key] && typeof object[key] === 'object' ? object[key] : undefined);
	const names = [...new Set(layers.flatMap(layer => Object.keys(layer.json).filter(key => key !== '$shared' && own(layer.json, key))))];
	const values = environment => {
		const map = new Map();
		for (const section of ['$shared', environment]) {
			for (const layer of layers) {
				for (const [key, value] of Object.entries((section && own(layer.json, section)) || {})) {
					if (['string', 'number', 'boolean'].includes(typeof value)) {
						const source = `${layer.source}${section === '$shared' ? ', shared' : `, ${section}`}`;
						map.set(key, { value: String(value), secret: layer.secret, source });
					}
				}
			}
		}
		return map;
	};
	return { names, values, privateFiles, errors };
}

function parseDotenv(text) {
	const map = new Map();
	for (const line of text.split('\n')) {
		const trimmed = line.trim();
		const equals = trimmed.indexOf('=');
		if (equals <= 0 || trimmed.startsWith('#')) {
			continue;
		}
		const key = trimmed.slice(0, equals).replace(/^export /, '').trim();
		let value = trimmed.slice(equals + 1).trim();
		const quote = value[0];
		if ((quote === '"' || quote === "'") && value.indexOf(quote, 1) > 0) {
			value = value.slice(1, value.indexOf(quote, 1));
		} else {
			const comment = value.indexOf(' #');
			value = comment < 0 ? value : value.slice(0, comment).trim();
		}
		map.set(key, value);
	}
	return map;
}

// The name's value from the nearest .env that has it.
function dotenv(directory, roots, name) {
	for (const folder of chain(directory, roots)) {
		let text;
		try {
			text = readNearby(path.join(folder, '.env'), roots, directory);
		} catch {
			continue;
		}
		const value = text === undefined ? undefined : parseDotenv(text).get(name);
		if (value !== undefined) {
			return value;
		}
	}
}

function usable(file) {
	try {
		if (!path.isAbsolute(file) || !fs.statSync(file).isFile()) {
			return false;
		}
		fs.accessSync(file, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

// The first of the `git.path` setting and the absolute PATH entries: a name alone could run a program of the folder.
function findGit(setting, searchPath = process.env.PATH ?? '', name = process.platform === 'win32' ? 'git.exe' : 'git') {
	const fromPath = searchPath.split(path.delimiter).filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, name));
	return [...[setting ?? []].flat().filter(file => typeof file === 'string'), ...fromPath].find(usable);
}

// The repository is untrusted: no hooks, no fsmonitor, no bare repository found on the way, no lazy fetch.
function git(program, directory, args) {
	const env = { ...process.env, LC_ALL: 'C', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', NoDefaultCurrentDirectoryInExePath: '1' };
	for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE']) {
		delete env[name];
	}
	return new Promise(resolve => {
		childProcess.execFile(program, ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit', ...args], {
			cwd: directory,
			timeout: 10_000,
			maxBuffer: 64 * 1024,
			env,
			windowsHide: true,
		}, error => resolve(error ? error.code : 0));
	});
}

// 'ignored', 'unignored', 'tracked', or undefined outside a repository or without git.
async function gitState(file, setting) {
	const program = findGit(setting);
	if (!program) {
		return;
	}
	const directory = path.dirname(file);
	const name = path.basename(file);
	const ignored = await git(program, directory, ['check-ignore', '-q', '--', name]);
	if (ignored !== 0 && ignored !== 1) {
		return;
	}
	if (await git(program, directory, ['ls-files', '--error-unmatch', '--', name]) === 0) {
		return 'tracked';
	}
	return ignored === 0 ? 'ignored' : 'unignored';
}

// Appends the line to the .gitignore beside the file.
function addToGitignore(file, roots) {
	const target = path.join(path.dirname(file), '.gitignore');
	let text = '';
	if (fs.existsSync(target)) {
		if (!contained(target, roots.length ? roots : [path.dirname(file)])) {
			throw new Error('.gitignore links out of the workspace and was not changed.');
		}
		text = readRegular(target, MAX_ENV).toString('utf8');
	} else if (fs.lstatSync(target, { throwIfNoEntry: false })) {
		throw new Error('.gitignore is a broken link and was not changed.');
	}
	fs.appendFileSync(target, `${text && !text.endsWith('\n') ? '\n' : ''}${path.basename(file)}\n`);
}

module.exports = { inside, under, contained, readRegular, findGit, chain, loadEnvironments, parseDotenv, dotenv, gitState, addToGitignore, ENV_FILE, PRIVATE_ENV_FILE };
