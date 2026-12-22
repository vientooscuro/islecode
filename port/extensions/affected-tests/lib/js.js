'use strict';
// JavaScript and TypeScript: nx or turbo when configured, else per package jest, vitest, node --test or bun test.
const fs = require('node:fs');
const path = require('node:path');
const { dirOf, baseName, under, relative, join, owner, reach, because, some } = require('./common');

const CODE = /\.([cm]?[jt]sx?|vue|svelte)$/;
const TEST = /(^|\/)__tests__\/|[._-](test|spec)\.[cm]?[jt]sx?$/;
const LOCK = /^(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/;
const CONFIG = /^(package\.json|pnpm-workspace\.yaml|nx\.json|turbo\.json|project\.json|\.npmrc|\.babelrc(\.json)?|\.swcrc|(ts|js)config(\.[\w-]+)?\.json|(jest|vitest|vite|babel)(\.[\w-]+)?\.(config|setup|workspace)(\.[\w-]+)?|jest\.preset\.[cm]?js|setupTests\.[cm]?[jt]sx?|\.env(\.[\w-]+)?)$/;
const FIXTURE = /(^|\/)(__mocks__|__fixtures__|fixtures|test-utils|testutils|testdata)\//;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(?:'([^'\n]{1,300})'|"([^"\n]{1,300})")/g;
const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte', '/index.ts', '/index.tsx', '/index.js', '/index.jsx'];
const MAX_PARSED = 6000;

function manifest(project, dir) {
	try {
		return JSON.parse(project.read(join(dir, 'package.json')) ?? '{}') ?? {};
	} catch {
		return {};
	}
}

/** Relative imports of every code file. Deleted files stay targets, so their importers are still found. */
function graph(project) {
	const known = new Set([...project.files, ...project.changed.map(file => file.path)]);
	const imports = new Map();
	for (const file of project.files) {
		if (!CODE.test(file) || imports.size >= MAX_PARSED) {
			continue;
		}
		const targets = [];
		for (const [, single, double] of (project.read(file) ?? '').matchAll(IMPORT)) {
			const spec = single ?? double;
			if (!spec.startsWith('.')) {
				continue;
			}
			const target = path.posix.join(dirOf(file), spec);
			// TypeScript names the emitted file: './a.js' is a.ts.
			const bare = target.replace(/\.[cm]?jsx?$/, '');
			const hit = EXTENSIONS.map(ext => target + ext).find(name => known.has(name)) ?? EXTENSIONS.slice(1).map(ext => bare + ext).find(name => known.has(name));
			if (hit) {
				targets.push(hit);
			}
		}
		imports.set(file, targets);
	}
	return imports;
}

function runnerOf(project, dir) {
	const pkg = manifest(project, dir);
	const deps = { ...pkg.dependencies, ...pkg.devDependencies };
	const script = typeof pkg.scripts?.test === 'string' ? pkg.scripts.test : '';
	const has = name => new RegExp(`(^|\\s)${name}(\\s|$)`).test(script);
	const config = name => [...project.files].some(file => dirOf(file) === dir && baseName(file).startsWith(`${name}.config.`));
	if (has('vitest') || (!script && (deps.vitest || config('vitest')))) {
		return { name: 'vitest', script };
	}
	if (has('jest') || (!script && (pkg.jest || deps.jest || config('jest')))) {
		return { name: 'jest', script };
	}
	if (/^node\s.*--test\b/.test(script)) {
		return { name: 'node', script };
	}
	if (/^bun test\b/.test(script)) {
		return { name: 'bun', script };
	}
	return script && !/no test specified/.test(script) ? { name: 'script', script } : undefined;
}

/** node_modules/.bin of the package or above, as its scripts find it. Nothing is ever installed. */
function binary(project, dir, name) {
	for (let at = dir; ; at = dirOf(at)) {
		const full = path.join(project.root, at, 'node_modules', '.bin', name);
		if (fs.existsSync(full)) {
			return [full];
		}
		if (fs.existsSync(path.join(project.root, at, '.pnp.cjs'))) {
			return ['yarn', name];
		}
		if (!at) {
			return undefined;
		}
	}
}

function manager(project) {
	const has = file => project.files.has(file);
	return has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lock') || has('bun.lockb') ? 'bun' : 'npm';
}

// Without this a corepack shim downloads the package manager it is asked for.
const ENV = { COREPACK_ENABLE_NETWORK: '0' };

function monorepo(project, changed) {
	const step = (tool, argv, env, extra) => ({ tool, cwd: '', argv, env: { ...ENV, ...env }, matcher: '$affected-js', reasons: [`${tool} decides which projects the change since ${project.base.slice(0, 8)} affects`], ...extra });
	const run = (tool, argv, env) => {
		const bin = binary(project, '', tool);
		return bin
			? { steps: [step(tool, [...bin, ...argv], env)], covered: changed, uncovered: [] }
			: { steps: [], covered: [], uncovered: [`${tool} is configured but not installed (no node_modules/.bin/${tool})`] };
	};
	if (project.files.has('nx.json')) {
		return run('nx', ['affected', '-t', 'test', `--base=${project.base}`]);
	}
	if (project.files.has('turbo.json') && /"test[":#]/.test(project.read('turbo.json') ?? '')) {
		return run('turbo', ['run', 'test', '--affected'], { TURBO_SCM_BASE: project.base });
	}
	return undefined;
}

/** `{ steps, covered, uncovered }` for the JavaScript side of the change. */
function select(project) {
	const packages = new Set([...project.files].filter(file => baseName(file) === 'package.json').map(dirOf));
	const relevant = project.changed.filter(file => owner(packages, file.path) !== undefined && !/\.(md|mdx|txt)$/i.test(file.path) && (CODE.test(file.path) || /\.(json|snap|css|scss|graphql|ya?ml)$/.test(file.path) || LOCK.test(baseName(file.path)) || CONFIG.test(baseName(file.path)) || FIXTURE.test(file.path)));
	// A lockfile, a tsconfig or a JSON file alone does not make a Python or Rust change a JavaScript one.
	if (!relevant.length) {
		return { steps: [], covered: [], uncovered: [] };
	}
	const whole = monorepo(project, relevant.map(file => file.path));
	if (whole) {
		return whole;
	}
	const imports = graph(project);
	const units = new Map();
	const covered = [];
	const uncovered = [];
	const unit = dir => units.get(dir) ?? units.set(dir, { files: [], whole: [], reasons: [] }).get(dir);
	const runners = new Map();
	for (const dir of packages) {
		const runner = runnerOf(project, dir);
		if (runner) {
			runners.set(dir, runner);
		}
	}
	const withRunner = new Set(runners.keys());
	const changedPackages = new Set();
	for (const file of relevant) {
		const name = baseName(file.path);
		const dir = owner(packages, file.path);
		if (LOCK.test(name) || (CONFIG.test(name) && !owner(withRunner, file.path)) || (CONFIG.test(name) && dir === '')) {
			// Shared by every package below it.
			for (const target of withRunner) {
				if (under(dirOf(file.path), target ? `${target}/` : '')) {
					unit(target).whole.push(`${file.path} changed`);
					covered.push(file.path);
				}
			}
			continue;
		}
		const at = owner(withRunner, file.path);
		if (at === undefined) {
			uncovered.push(`${file.path}: no test script, jest or vitest was found for it`);
			continue;
		}
		changedPackages.add(dir);
		if (CONFIG.test(name) || FIXTURE.test(file.path)) {
			unit(at).whole.push(`${file.path} is ${CONFIG.test(name) ? 'configuration' : 'a shared fixture'}`);
		} else if (name.endsWith('.snap')) {
			const test = join(dirOf(dirOf(file.path)), name.slice(0, -5));
			if (project.files.has(test)) {
				unit(at).files.push(test);
			}
		} else if (CODE.test(file.path) || name.endsWith('.json')) {
			if (file.deleted && ['jest', 'vitest'].includes(runners.get(at).name)) {
				unit(at).whole.push(`${file.path} was deleted, and ${runners.get(at).name} cannot relate tests to a file that is gone`);
			}
			unit(at).files.push(file.path);
		} else {
			uncovered.push(`${file.path}: not imported code, no test was selected for it`);
			continue;
		}
		covered.push(file.path);
	}
	// Packages of the workspace that depend on a changed one.
	const names = new Map([...packages].map(dir => [manifest(project, dir).name, dir]).filter(([name]) => name));
	const queue = [...changedPackages];
	for (let i = 0; i < queue.length; i++) {
		const changedName = manifest(project, queue[i]).name;
		for (const dir of names.values()) {
			const pkg = manifest(project, dir);
			if (changedName && !queue.includes(dir) && changedName in { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies }) {
				queue.push(dir);
				if (withRunner.has(dir)) {
					unit(dir).whole.push(`it depends on ${changedName}, which changed`);
				}
			}
		}
	}
	const steps = [];
	for (const [dir, { files, whole }] of units) {
		const { name, script } = runners.get(dir);
		const found = reach(imports, files);
		const tests = [...found.keys()].filter(file => TEST.test(file) && under(dir, file) && project.files.has(file)).sort();
		const reasons = whole.length ? some(whole) : some(tests.map(test => because(found, test)));
		const local = file => `./${relative(dir, file)}`;
		const present = files.filter(file => project.files.has(file) && under(dir, file));
		const step = { tool: name, cwd: dir, env: ENV, matcher: '$affected-js', reasons, whole: whole.length > 0 };
		const suite = () => ({ ...step, argv: [manager(project), 'run', 'test'], whole: true });
		if (name === 'script') {
			steps.push({ ...suite(), tool: manager(project), reasons: [`the test script is "${script.slice(0, 120)}", which has no known way to select tests`, ...reasons] });
			continue;
		}
		if (name === 'node' || name === 'bun') {
			if (whole.length) {
				steps.push(suite());
			} else if (tests.length) {
				steps.push({ ...step, argv: name === 'node' ? ['node', '--test', ...tests.map(local)] : ['bun', 'test', ...tests.map(local)] });
			} else {
				uncovered.push(...files.map(file => `${file}: no test imports it`));
			}
			continue;
		}
		if (!whole.length && !present.length && !tests.length) {
			continue;
		}
		const bin = binary(project, dir, name);
		if (!bin) {
			uncovered.push(`${name} is not installed for ${dir || 'the root package'} (no node_modules/.bin/${name})`);
			continue;
		}
		const related = [...new Set([...present, ...tests])].map(local);
		const argv = name === 'jest'
			? [...bin, ...(whole.length ? [] : ['--findRelatedTests', ...related]), '--passWithNoTests']
			: [...bin, ...(whole.length ? ['run'] : ['related', ...related, '--run']), '--passWithNoTests'];
		if (!script || /^(jest|vitest( run)?)$/.test(script.trim())) {
			steps.push({ ...step, argv });
		} else {
			steps.push({ ...step, argv, note: `the test script is "${script.slice(0, 120)}"; what it sets up besides ${name} is not repeated` });
		}
	}
	return { steps, covered, uncovered };
}

module.exports = { select };
