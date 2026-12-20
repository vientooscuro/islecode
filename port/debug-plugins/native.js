'use strict';

const { createHash } = require('node:crypto');
const { mkdir, mkdtemp, stat } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');

function args(config, name) {
	const values = config[name] ?? [];
	if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) {
		throw new Error(name + ' must be an array of strings.');
	}
	return values;
}

async function cargoRoot(root, file) {
	const path = file && relative(root, file);
	let dir = path && !isAbsolute(path) && !path.startsWith('..' + sep) ? dirname(file) : root;
	for (;;) {
		try {
			if ((await stat(join(dir, 'Cargo.toml'))).isFile()) return dir;
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
		}
		if (dir === root || dir === dirname(dir)) return;
		dir = dirname(dir);
	}
}

async function cargo(dir, config, run, pick) {
	const output = await run('cargo', ['build', '--message-format=json', ...args(config, 'cargoArgs')], dir);
	const targets = new Map();
	for (const line of output.split('\n')) {
		if (!line.startsWith('{')) continue;
		const { reason, target, executable, profile } = JSON.parse(line);
		if (reason !== 'compiler-artifact' || !executable || profile?.test ||
			!target.kind.some(kind => kind === 'bin' || kind === 'example')) continue;
		const program = resolve(dir, executable);
		targets.set(program, { label: target.name, description: program, program });
	}
	if (!targets.size) throw new Error('Cargo built no executable. Select a binary with cargoArgs or specify program.');
	const items = [...targets.values()];
	return (items.length === 1 ? items[0] : await pick('Select Rust Executable', items))?.program;
}

async function prepare({ id, root, file, config, run, pick, outputDir, manifestDir }) {
	root = resolve(root);
	if (config.program) return resolve(root, config.program);
	const rust = id === 'rust';
	if (rust) {
		const dir = manifestDir === undefined ? await cargoRoot(root, file) : manifestDir;
		if (dir) return cargo(dir, config, run, pick);
	}
	if (!file || !(rust ? /\.rs$/i : /\.(cpp|cxx|cc|c\+\+|C)$/).test(file)) {
		throw new Error('Open a ' + (rust ? 'Rust' : 'C++') + ' source file or specify program.');
	}
	const options = args(config, 'compilerArgs');
	const dir = outputDir || await mkdtemp(join(tmpdir(), 'islecode-debug-'));
	if (outputDir) await mkdir(dir, { recursive: true, mode: 0o700 });
	const source = resolve(root, file);
	const key = createHash('sha256').update(source).digest('hex').slice(0, 24);
	const program = join(dir, key + (process.platform === 'win32' ? '.exe' : ''));
	const flags = rust ? ['-g', '--crate-name', 'islecode_debug'] : ['-g', '-O0'];
	await run(config.compiler || (rust ? 'rustc' : 'clang++'), [...flags, ...options, source, '-o', program], root);
	return program;
}

module.exports = { prepare, cargoRoot };
