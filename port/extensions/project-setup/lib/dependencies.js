'use strict';
// Findings about installed dependencies: absent, behind the lockfile, or a lockfile nobody agrees on.
const { readText, readJson, isFile, isDirectory, stat, names } = require('./files');

const JS_LOCKS = [['package-lock.json', 'npm'], ['npm-shrinkwrap.json', 'npm'], ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun']];
const MARKERS = { npm: 'node_modules/.package-lock.json', pnpm: 'node_modules/.modules.yaml', yarn: 'node_modules/.yarn-integrity', bun: 'node_modules' };
const BIG = 8 * 1024 * 1024;

const finding = (id, severity, rank, title, detail, command, file) => ({
	id: `deps:${id}`, severity, rank, title, detail, file,
	action: command ? { kind: 'terminal', command } : file ? { kind: 'open', file, line: 1 } : undefined,
});

async function newer(root, lock, marker) {
	const [a, b] = await Promise.all([stat(root, lock), stat(root, marker)]);
	return a && b && a.mtimeMs > b.mtimeMs + 2000 ? Math.round(a.mtimeMs) : undefined;
}

// npm writes what it installed beside the packages: compare versions rather than times, which a checkout changes.
async function npmDrift(root, lock) {
	const [wanted, have] = await Promise.all([readJson(root, lock, BIG), readJson(root, MARKERS.npm, BIG)]);
	if (!wanted?.packages || !have?.packages) {
		return undefined;
	}
	const drift = [];
	for (const [key, entry] of Object.entries(wanted.packages)) {
		if (!key.startsWith('node_modules/') || entry.link || entry.optional || entry.devOptional || entry.peer) {
			continue;
		}
		const installed = have.packages[key];
		if (!installed || installed.version !== entry.version) {
			drift.push({ label: key.slice(key.lastIndexOf('node_modules/') + 13), description: installed ? `${installed.version} installed, ${entry.version} locked` : `${entry.version} is not installed` });
		}
	}
	return drift;
}

async function javascript(root) {
	const manifest = await readJson(root, 'package.json');
	if (!manifest) {
		return [];
	}
	const out = [];
	const locks = [];
	for (const [file, manager] of JS_LOCKS) {
		if (await isFile(root, file)) {
			locks.push({ file, manager });
		}
	}
	const declared = /^(npm|pnpm|yarn|bun)@/.exec(String(manifest.packageManager ?? ''))?.[1];
	const families = [...new Set(locks.map(lock => lock.manager))];
	if (families.length > 1) {
		out.push(finding(`locks:${locks.map(l => l.file).join(',')}`, 'warning', 70, 'Two lockfiles', `${locks.map(l => l.file).join(' and ')}${declared ? `; package.json names ${declared}` : ''}`, undefined, 'package.json'));
	} else if (declared && families.length && families[0] !== declared) {
		out.push(finding(`manager:${declared}:${locks[0].file}`, 'warning', 70, `Lockfile is not from ${declared}`, `package.json names ${declared}, ${locks[0].file} is here`, undefined, 'package.json'));
	}
	const manager = declared ?? families[0] ?? 'npm';
	const lock = locks.find(l => l.manager === manager) ?? locks[0];
	const wants = ['dependencies', 'devDependencies'].some(key => Object.keys(manifest[key] ?? {}).length) || !!manifest.workspaces;
	if (!wants) {
		return out;
	}
	const install = manager === 'npm' && lock?.manager === 'npm' ? 'npm ci' : `${manager} install`;
	if (!await isDirectory(root, 'node_modules')) {
		if (!await isFile(root, '.pnp.cjs')) {
			out.push(finding('js:missing', 'error', 30, 'Dependencies not installed', lock ? `no node_modules; ${lock.file} is here` : 'no node_modules', install, 'package.json'));
		}
		return out;
	}
	if (!lock) {
		return out;
	}
	if (manager === 'npm' && lock.manager === 'npm') {
		const drift = await npmDrift(root, lock.file);
		if (drift) {
			if (drift.length) {
				const entry = finding(`js:drift:${drift.length}:${drift[0].label}`, 'error', 31, `${drift.length} ${drift.length === 1 ? 'package is' : 'packages are'} out of date`, `node_modules is behind ${lock.file}`, 'npm ci', lock.file);
				entry.items = drift.slice(0, 20);
				out.push(entry);
			}
			return out;
		}
	}
	const marker = manager === 'yarn' && await isFile(root, 'node_modules/.yarn-state.yml') ? 'node_modules/.yarn-state.yml' : MARKERS[manager];
	const changed = await newer(root, lock.file, marker);
	if (changed) {
		out.push(finding(`js:stale:${changed}`, 'warning', 65, 'Dependencies may be stale', `${lock.file} changed after the last install`, `${manager} install`, lock.file));
	}
	return out;
}

async function sitePackages(root, venv) {
	for (const name of await names(root, `${venv}/lib`)) {
		if (name.startsWith('python')) {
			return `${venv}/lib/${name}/site-packages`;
		}
	}
	return undefined;
}

async function python(root, env) {
	const uv = await isFile(root, 'uv.lock');
	const requirements = await isFile(root, 'requirements.txt');
	if (!uv && !requirements) {
		return [];
	}
	const lock = uv ? 'uv.lock' : 'requirements.txt';
	const venv = await isDirectory(root, '.venv') ? '.venv' : await isDirectory(root, 'venv') ? 'venv' : undefined;
	const install = uv ? 'uv sync' : venv ? `${venv}/bin/pip install -r requirements.txt` : 'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt';
	if (!venv) {
		return env.VIRTUAL_ENV && !uv ? [] : [finding('py:missing', 'error', 30, 'No virtual environment', `no .venv; ${lock} is here`, install, lock)];
	}
	const site = await sitePackages(root, venv);
	const changed = site && await newer(root, lock, site);
	return changed ? [finding(`py:stale:${changed}`, 'warning', 65, 'Dependencies may be stale', `${lock} changed after the last install`, install, lock)] : [];
}

async function pods(root) {
	if (!await isFile(root, 'Podfile')) {
		return [];
	}
	const gemfile = await readText(root, 'Gemfile') ?? '';
	const command = gemfile.includes('cocoapods') ? 'bundle exec pod install' : 'pod install';
	const [lock, manifest] = await Promise.all([readText(root, 'Podfile.lock', BIG), readText(root, 'Pods/Manifest.lock', BIG)]);
	if (manifest === undefined) {
		return [finding('pods:missing', 'error', 30, 'Pods not installed', 'no Pods/Manifest.lock', command, 'Podfile')];
	}
	return lock !== undefined && lock !== manifest ? [finding('pods:drift', 'error', 31, 'Pods do not match Podfile.lock', 'Pods/Manifest.lock differs', command, 'Podfile.lock')] : [];
}

async function composer(root) {
	const manifest = await readJson(root, 'composer.json');
	if (!manifest || !Object.keys({ ...manifest.require, ...manifest['require-dev'] }).some(name => name.includes('/'))) {
		return [];
	}
	if (!await isFile(root, 'vendor/composer/installed.json')) {
		return [finding('php:missing', 'error', 30, 'Dependencies not installed', 'no vendor/composer/installed.json', 'composer install', 'composer.json')];
	}
	const changed = await newer(root, 'composer.lock', 'vendor/composer/installed.json');
	return changed ? [finding(`php:stale:${changed}`, 'warning', 65, 'Dependencies may be stale', 'composer.lock changed after the last install', 'composer install', 'composer.lock')] : [];
}

async function goVendor(root) {
	const modules = await readText(root, 'vendor/modules.txt', BIG);
	const goMod = modules !== undefined && await readText(root, 'go.mod');
	if (!goMod) {
		return [];
	}
	const have = new Set(modules.split('\n').filter(line => line.startsWith('# ')).map(line => line.split(' ').slice(1, 3).join(' ')));
	let block = false;
	const missing = [];
	for (const raw of goMod.split('\n')) {
		const line = raw.trim();
		if (line.startsWith('require (')) {
			block = true;
		} else if (line === ')') {
			block = false;
		} else if (block || line.startsWith('require ')) {
			const [name, version] = line.replace(/^require /, '').split(/\s+/);
			if (version?.startsWith('v') && !have.has(`${name} ${version}`)) {
				missing.push(name);
			}
		}
	}
	return missing.length ? [finding(`go:vendor:${missing.length}:${missing[0]}`, 'error', 31, 'vendor is out of date', `${missing.length} ${missing.length === 1 ? 'module differs' : 'modules differ'} from go.mod`, 'go mod vendor', 'go.mod')] : [];
}

async function swiftPackages(root) {
	if (!await isFile(root, 'Package.swift') || !await isFile(root, 'Package.resolved')) {
		return [];
	}
	return await isDirectory(root, '.build') ? [] : [finding('swift:resolve', 'info', 66, 'Packages not resolved', 'no .build; Package.resolved is here', 'swift package resolve', 'Package.swift')];
}

async function dependencyFindings({ root, env }) {
	return (await Promise.all([javascript(root), python(root, env), pods(root), composer(root), goVendor(root), swiftPackages(root)])).flat();
}

module.exports = { dependencyFindings };
