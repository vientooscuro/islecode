'use strict';
// Swift package targets and Gradle and Maven modules, read from their manifests as text: nothing of the project runs.
const fs = require('node:fs');
const path = require('node:path');
const { dirOf, baseName, under, join, owner, dirsWith, some } = require('./common');

const nothing = () => ({ steps: [], covered: [], uncovered: [] });

/** The units a change reaches: each changed one and everything that depends on it. */
function dependents(units, changed) {
	const affected = new Map(changed);
	const queue = [...affected.keys()];
	for (let i = 0; i < queue.length; i++) {
		for (const unit of units) {
			if (!affected.has(unit.name) && unit.deps.includes(queue[i])) {
				affected.set(unit.name, `${unit.name} depends on ${queue[i]}`);
				queue.push(unit.name);
			}
		}
	}
	return affected;
}

/** The text between the parenthesis at `open` and its match; strings are skipped. */
function call(text, open) {
	for (let i = open, depth = 0; i < text.length; i++) {
		if (text[i] === '"') {
			for (i++; i < text.length && text[i] !== '"'; i += text[i] === '\\' ? 2 : 1);
		} else if (text[i] === '(') {
			depth++;
		} else if (text[i] === ')' && --depth === 0) {
			return text.slice(open + 1, i);
		}
	}
	return undefined;
}

function swiftTargets(manifest) {
	const text = manifest.split('\n').map(line => (line.trimStart().startsWith('//') ? '' : line)).join('\n');
	const targets = [];
	let end = 0;
	for (const match of text.matchAll(/\.(target|testTarget|executableTarget|macro)\s*\(/g)) {
		const open = match.index + match[0].length - 1;
		const body = open >= end ? call(text, open) : '';
		if (body === undefined) {
			// Never closed: nothing after it can be read either.
			break;
		}
		const name = body && /\bname:\s*"([\w-]+)"/.exec(body)?.[1];
		if (!name) {
			continue;
		}
		// A dependency written .target(name:) inside this one is not a target of its own.
		end = open + body.length;
		const at = body.indexOf('dependencies:');
		const list = at < 0 ? '' : body.slice(at, body.indexOf(']', at) + 1);
		const test = match[1] === 'testTarget';
		targets.push({ name, test, dir: /\bpath:\s*"([^"]+)"/.exec(body)?.[1] ?? `${test ? 'Tests' : 'Sources'}/${name}`, deps: [...list.matchAll(/"([\w-]+)"/g)].map(found => found[1]) });
	}
	return targets;
}

function swift(project) {
	const result = nothing();
	for (const root of dirsWith(project.files, name => name === 'Package.swift')) {
		const mine = project.changed.filter(file => under(root, file.path) && (/\.(swift|h|c|cpp|m|mm)$|(^|\/)Package\.resolved$/.test(file.path) || /(^|\/)(Sources|Tests)\//.test(file.path)));
		if (!mine.length) {
			continue;
		}
		const targets = swiftTargets(project.read(join(root, 'Package.swift')) ?? '');
		const changed = [];
		let whole;
		for (const { path: file } of mine) {
			const target = targets.find(entry => under(join(root, entry.dir), file));
			if (/^Package(@swift[\d.-]+)?\.(swift|resolved)$/.test(baseName(file))) {
				whole = `${file} changed`;
			} else if (target) {
				changed.push([target.name, `${file} changed`]);
			} else {
				whole = `${file} is in no target that could be read from Package.swift`;
			}
			result.covered.push(file);
		}
		const step = { tool: 'swift', cwd: root, matcher: '$affected-compiler' };
		if (whole) {
			result.steps.push({ ...step, argv: ['swift', 'test'], whole: true, reasons: [whole] });
			continue;
		}
		const affected = dependents(targets, changed);
		const tests = targets.filter(target => target.test && affected.has(target.name)).map(target => target.name).sort();
		if (tests.length) {
			result.steps.push({ ...step, argv: ['swift', 'test', '--filter', `^(${tests.join('|')})\\.`], reasons: some(tests.map(name => affected.get(name))) });
		} else {
			result.uncovered.push(...mine.map(file => `${file.path}: no test target depends on it`));
		}
	}
	return result;
}

const JVM = /(^|\/)src\/|\.(java|kt|kts|gradle|scala)$|(^|\/)(pom\.xml|gradle\.properties|libs\.versions\.toml|gradle-wrapper\.properties)$/;

function wrapper(project, root, name, fallback) {
	const full = path.join(project.root, root, name);
	// Through sh: a wrapper committed without the executable bit still runs.
	return fs.existsSync(full) ? ['sh', `./${name}`] : [fallback];
}

/** Shared by Gradle and Maven: modules, what depends on what, and the changes that mean everything. */
function modules(project, root, units, shared, suite, selected, result) {
	const mine = project.changed.filter(file => under(root, file.path) && JVM.test(file.path));
	if (!mine.length) {
		return;
	}
	const dirs = new Map(units.map(unit => [unit.dir, unit]));
	const changed = [];
	let whole;
	for (const { path: file } of mine) {
		const unit = dirs.get(owner(new Set(dirs.keys()), file));
		if (shared(file) || !unit || unit.dir === root) {
			whole = `${file} is shared by every module`;
		} else {
			changed.push([unit.name, `${file} changed`]);
		}
		result.covered.push(file);
	}
	const affected = dependents(units, changed);
	result.steps.push(whole ? { ...suite, whole: true, reasons: [whole] } : { ...suite, argv: selected([...affected.keys()].sort()), reasons: some([...affected.values()]) });
}

function gradle(project) {
	const result = nothing();
	for (const root of dirsWith(project.files, name => /^settings\.gradle(\.kts)?$/.test(name))) {
		const settings = project.read(join(root, 'settings.gradle')) ?? project.read(join(root, 'settings.gradle.kts')) ?? '';
		const names = new Set();
		for (const line of settings.split('\n')) {
			if (/^\s*include\b/.test(line)) {
				for (const [, name] of line.matchAll(/["']:?([\w.:-]+)["']/g)) {
					names.add(`:${name}`);
				}
			}
		}
		const accessor = name => name.replace(/[-_](\w)/g, (_, letter) => letter.toUpperCase()).split(':').join('.');
		const units = [...names].map(name => {
			const dir = join(root, ...name.slice(1).split(':'));
			const build = project.read(join(dir, 'build.gradle')) ?? project.read(join(dir, 'build.gradle.kts')) ?? '';
			const deps = [...build.matchAll(/project\s*\(\s*(?:path\s*[:=]\s*)?["'](:[\w.:-]+)["']/g)].map(found => found[1]);
			for (const other of names) {
				if (new RegExp(`\\bprojects${accessor(other).replace(/\./g, '\\.')}\\b(?!\\.)`).test(build)) {
					deps.push(other);
				}
			}
			return { name, dir, deps };
		});
		const argv = wrapper(project, root, 'gradlew', 'gradle');
		// A moved module directory cannot be told from the text.
		const moved = settings.includes('projectDir');
		const shared = file => moved || /(^|\/)(settings\.gradle(\.kts)?|gradle\.properties|libs\.versions\.toml|gradle-wrapper\.properties)$/.test(file) || under(join(root, 'buildSrc'), file);
		modules(project, root, units, shared, { tool: 'gradle', cwd: root, argv: [...argv, 'test'], matcher: '$affected-compiler' }, list => [...argv, ...list.map(name => `${name}:test`)], result);
	}
	return result;
}

function maven(project) {
	const result = nothing();
	const poms = dirsWith(project.files, name => name === 'pom.xml');
	const roots = [...poms].filter(dir => !dir || owner(poms, dir) === undefined);
	for (const root of roots) {
		const listed = [...(project.read(join(root, 'pom.xml')) ?? '').matchAll(/<module>\s*([\w./-]+)\s*<\/module>/g)].map(found => join(root, found[1]));
		const read = listed.map(dir => {
			const pom = project.read(join(dir, 'pom.xml')) ?? '';
			const own = pom.replace(/<parent>[\s\S]*?<\/parent>/, '').replace(/<dependencies>[\s\S]*?<\/dependencies>/g, '');
			const uses = [...pom.matchAll(/<dependency>[\s\S]*?<artifactId>\s*([\w.-]+)\s*<\/artifactId>/g)].map(found => found[1]);
			return { name: join(path.posix.relative(root, dir)), artifact: /<artifactId>\s*([\w.-]+)\s*<\/artifactId>/.exec(own)?.[1], dir, uses };
		});
		const units = read.map(unit => ({ ...unit, deps: read.filter(other => unit.uses.includes(other.artifact)).map(other => other.name) }));
		const argv = wrapper(project, root, 'mvnw', 'mvn');
		modules(project, root, units, () => false, { tool: 'maven', cwd: root, argv: [...argv, 'test'], matcher: '$affected-compiler' }, list => [...argv, '-pl', list.join(','), '-am', 'test'], result);
	}
	return result;
}

module.exports = { swift, gradle, maven, swiftTargets };
