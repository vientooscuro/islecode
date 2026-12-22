'use strict';
// pytest: the static import graph of the project's own modules, with what each conftest.py reaches.
const fs = require('node:fs');
const path = require('node:path');
const { dirOf, baseName, under, relative, join, owner, dirsWith, reach, because, some } = require('./common');

const TEST = /(^|\/)(test_[^/]*|[^/]*_test)\.py$/;
const CONFIG = /^(pytest\.ini|pyproject\.toml|setup\.cfg|setup\.py|tox\.ini|requirements[\w.-]*\.txt|uv\.lock|poetry\.lock|Pipfile(\.lock)?)$/;
const MANIFEST = /^(pytest\.ini|pyproject\.toml|setup\.cfg|setup\.py|tox\.ini)$/;
const MAX_PARSED = 6000;

/** Each dotted name a file can be imported by: from the root and from the folders that start an import path. */
function moduleIndex(files) {
	const packages = dirsWith(files, name => name === '__init__.py');
	const index = new Map();
	for (const file of files) {
		if (!file.endsWith('.py')) {
			continue;
		}
		const parts = file.slice(0, -3).split('/');
		if (parts.at(-1) === '__init__') {
			parts.pop();
		}
		for (let i = 0; i < parts.length; i++) {
			const prefix = parts.slice(0, i).join('/');
			if (i === 0 || !packages.has(prefix)) {
				const name = parts.slice(i).join('.');
				(index.get(name) ?? index.set(name, []).get(name)).push(file);
			}
		}
	}
	return index;
}

/** `import a.b` and `from .a import (b, c)` as dotted names, relative ones resolved against the file. */
function importedNames(file, text) {
	const names = [];
	const lines = text.replace(/\\\r?\n/g, ' ').split('\n');
	for (let i = 0; i < lines.length; i++) {
		let line = lines[i].split('#')[0].trim();
		if (!line.startsWith('from ') && !line.startsWith('import ')) {
			continue;
		}
		while (line.includes('(') && !line.includes(')') && i + 1 < lines.length) {
			line += ` ${lines[++i].split('#')[0].trim()}`;
		}
		const words = list => list.replace(/[()]/g, ' ').split(',').map(part => part.trim().split(/\s+/)[0]).filter(Boolean);
		if (line.startsWith('import ')) {
			names.push(...words(line.slice(7)));
			continue;
		}
		const at = line.indexOf(' import ');
		if (at < 0) {
			continue;
		}
		let from = line.slice(5, at).trim();
		const dots = from.length - from.replace(/^\.+/, '').length;
		if (dots) {
			const parts = dirOf(file).split('/').filter(Boolean);
			from = [...parts.slice(0, parts.length - dots + 1), from.slice(dots)].filter(Boolean).join('.');
		}
		names.push(from, ...words(line.slice(at + 8)).map(name => (from ? `${from}.${name}` : name)));
	}
	return names;
}

function graph(project) {
	const all = new Set([...project.files, ...project.changed.map(file => file.path)]);
	const index = moduleIndex(all);
	const imports = new Map();
	for (const file of project.files) {
		if (!file.endsWith('.py') || imports.size >= MAX_PARSED) {
			continue;
		}
		const targets = new Set();
		for (const name of importedNames(file, project.read(file) ?? '')) {
			const parts = name.split('.');
			// Importing a.b.c runs a and a.b too.
			for (let i = 1; i <= parts.length; i++) {
				for (const hit of index.get(parts.slice(0, i).join('.')) ?? []) {
					if (hit !== file) {
						targets.add(hit);
					}
				}
			}
		}
		imports.set(file, [...targets]);
	}
	return imports;
}

/** The project's own environment first, then its manager, then python3. */
function interpreter(project, dir) {
	for (let at = dir; ; at = dirOf(at)) {
		for (const venv of ['.venv', 'venv']) {
			const full = path.join(project.root, at, venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
			if (fs.existsSync(full)) {
				return [full];
			}
		}
		if (project.files.has(join(at, 'poetry.lock'))) {
			return ['poetry', 'run', 'python'];
		}
		if (project.files.has(join(at, 'Pipfile.lock'))) {
			return ['pipenv', 'run', 'python'];
		}
		if (!at) {
			return ['python3'];
		}
	}
}

function select(project) {
	const tests = [...project.files].filter(file => TEST.test(file));
	const relevant = project.changed.filter(file => file.path.endsWith('.py') || CONFIG.test(baseName(file.path)) || /(^|\/)tests?\//.test(file.path));
	if (!tests.length || !relevant.length) {
		return { steps: [], covered: [], uncovered: [] };
	}
	const roots = dirsWith(project.files, name => MANIFEST.test(name));
	roots.add('');
	const imports = graph(project);
	const covered = [];
	const uncovered = [];
	const whole = new Map();
	const starts = [];
	const below = new Map();
	for (const { path: file } of relevant) {
		const name = baseName(file);
		const dir = owner(roots, file);
		if (CONFIG.test(name)) {
			whole.set(dirOf(file), `${file} changed`);
		} else if (name === 'conftest.py') {
			below.set(dirOf(file), `${file} changed`);
		} else if (file.endsWith('.py')) {
			starts.push(file);
			continue;
		} else if (tests.some(test => under(dir, test))) {
			whole.set(dir, `${file} is test data any test may read`);
		} else {
			continue;
		}
		covered.push(file);
	}
	const found = reach(imports, starts);
	for (const file of found.keys()) {
		if (baseName(file) === 'conftest.py') {
			below.set(dirOf(file), `${because(found, file)}; its fixtures reach every test below`);
		}
	}
	const selected = new Map();
	for (const test of tests) {
		const conftest = [...below.keys()].find(dir => under(dir, test));
		if (found.has(test)) {
			selected.set(test, because(found, test));
		} else if (conftest !== undefined) {
			selected.set(test, below.get(conftest));
		}
	}
	// A changed module counts as covered when some test reaches it.
	const reached = new Set();
	for (const test of selected.keys()) {
		for (let at = test; at !== undefined; at = found.get(at)) {
			reached.add(at);
		}
	}
	for (const file of starts) {
		if (reached.has(file) || [...below.keys()].some(dir => under(dir, file))) {
			covered.push(file);
		} else {
			uncovered.push(`${file}: no test imports it`);
		}
	}
	const byRoot = new Map();
	for (const test of tests) {
		const dir = owner(roots, test);
		const changedAbove = [...whole.keys()].find(at => under(at, dir ? `${dir}/` : ''));
		if (changedAbove !== undefined || selected.has(test)) {
			const unit = byRoot.get(dir) ?? byRoot.set(dir, { tests: [], whole: changedAbove === undefined ? undefined : whole.get(changedAbove) }).get(dir);
			unit.tests.push(test);
		}
	}
	const steps = [];
	for (const [dir, unit] of byRoot) {
		const all = unit.whole || unit.tests.length > 200;
		steps.push({
			tool: 'pytest',
			cwd: dir,
			argv: [...interpreter(project, dir), '-m', 'pytest', ...(all ? [] : unit.tests.sort().map(test => `./${relative(dir, test)}`))],
			matcher: '$affected-python',
			whole: Boolean(all),
			reasons: unit.whole ? [unit.whole] : some(unit.tests.map(test => selected.get(test))),
		});
	}
	return { steps, covered, uncovered };
}

module.exports = { select, importedNames };
