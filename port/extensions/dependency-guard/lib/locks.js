'use strict';
// Every package of each lockfile format: versions, install scripts and sources other than the public registry.
const { parseToml } = require('./toml');
const { normalize, clean, swiftIdentity } = require('./manifests');
const { registrySource } = require('./hosts');

/** Lockfiles by ecosystem, the one a folder is most likely to use first. */
const LOCK_FILES = {
	npm: ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'],
	cargo: ['Cargo.lock'],
	python: ['uv.lock', 'poetry.lock'],
	requirements: [],
	go: [],
	swift: ['Package.resolved'],
	ruby: ['Gemfile.lock'],
	php: ['composer.lock'],
};

function builder(ecosystem) {
	const packages = new Map();
	return {
		packages,
		add(name, version, { source = 'registry', url, host, installScript, top } = {}) {
			if (!name) {
				return;
			}
			const shown = clean(name);
			const key = normalize(ecosystem, shown);
			let entry = packages.get(key);
			if (!entry) {
				packages.set(key, (entry = { name: shown, versions: [], source, url: undefined, hosts: [], installScript: false, top: undefined }));
			}
			const v = version ? clean(version) : '';
			if (v && !entry.versions.includes(v)) {
				entry.versions.push(v);
			}
			if (source !== 'registry') {
				entry.source = source;
				entry.url = url ? clean(url) : entry.url;
			}
			if (host !== undefined && !entry.hosts.includes(host)) {
				entry.hosts.push(host);
			}
			entry.installScript ||= Boolean(installScript);
			if (top) {
				entry.top = v;
			}
		},
	};
}

/** The source of a resolved URL of a JavaScript lockfile. */
function resolvedSource(url) {
	if (!url) {
		return {};
	}
	if (/^git(\+|:|@)|^(ssh|github):|^https?:\/\/codeload\.github\.com\/|\.git(#|$)/.test(url)) {
		return { source: 'git', url };
	}
	if (/^(file|link|portal|workspace):|^\.{0,2}\//.test(url)) {
		return { source: 'path', url };
	}
	return registrySource('npm', url);
}

function npmLock(text) {
	const json = JSON.parse(text);
	const out = builder('npm');
	if (json.packages) {
		for (const [key, entry] of Object.entries(json.packages)) {
			const at = key.lastIndexOf('node_modules/');
			if (at < 0) {
				continue;
			}
			const name = entry.name ?? key.slice(at + 'node_modules/'.length);
			const source = entry.link ? { source: 'path' } : resolvedSource(entry.resolved);
			out.add(name, entry.version, { ...source, installScript: entry.hasInstallScript, top: at === 0 });
		}
		return out.packages;
	}
	const walk = (dependencies, depth) => {
		for (const [name, entry] of Object.entries(dependencies ?? {})) {
			const url = /^(git|file|https?)/.test(entry.version) ? entry.version : entry.resolved;
			out.add(name, entry.version, { ...resolvedSource(url), top: depth === 0 });
			if (depth < 64) {
				walk(entry.dependencies, depth + 1);
			}
		}
	};
	walk(json.dependencies, 0);
	return out.packages;
}

const unquote = text => text.replace(/^['"]|['"]$/g, '');

/** Splits `name@range` at the `@` that is not the scope's. */
function nameAt(spec) {
	const at = spec.indexOf('@', 1);
	return at < 0 ? [spec, ''] : [spec.slice(0, at), spec.slice(at + 1)];
}

function pnpmLock(text) {
	const out = builder('npm');
	let inPackages = false;
	let current;
	const flush = () => current && out.add(current.name, current.version, current);
	for (const line of text.split('\n')) {
		if (/^\S/.test(line)) {
			flush();
			current = undefined;
			inPackages = /^packages:/.test(line);
		} else if (inPackages && /^ {2}\S.*:\s*(\{\})?\s*$/.test(line)) {
			flush();
			let key = unquote(line.trim().replace(/:\s*(\{\})?$/, '')).replace(/\(.*$/, '').replace(/^\//, '');
			let [name, version] = nameAt(key);
			if (!version) {
				const match = /^((@[^/]+\/)?[^/]+)\/([^/_]+)/.exec(key);
				[name, version] = match ? [match[1], match[3]] : [key, ''];
			}
			current = { name, version, ...(/^(https?:|git|file:|link:)|:\/\//.test(version) ? resolvedSource(version) : {}) };
		} else if (current) {
			const field = /^ {4}(\w+):\s*(.*)$/.exec(line);
			if (field?.[1] === 'requiresBuild') {
				current.installScript = field[2] === 'true';
			} else if (field?.[1] === 'resolution') {
				const tarball = /tarball:\s*([^,}]+)/.exec(field[2])?.[1];
				const repo = /repo:\s*([^,}]+)/.exec(field[2])?.[1];
				Object.assign(current, repo ? { source: 'git', url: repo } : resolvedSource(tarball));
			}
		}
	}
	flush();
	return out.packages;
}

/** Yarn 1's own format and Yarn Berry's YAML: a header of requirements, then indented fields. */
function yarnLock(text) {
	const out = builder('npm');
	let current;
	const flush = () => current && out.add(current.name, current.version, current);
	for (const line of text.split('\n')) {
		if (/^\S.*:\s*$/.test(line) && !line.startsWith('#')) {
			flush();
			const header = unquote(line.trim().slice(0, -1).split(',')[0].trim());
			const [name, range] = nameAt(header);
			current = header === '__metadata' ? undefined : { name, version: '' };
			if (current && /^(workspace|portal|link):/.test(range)) {
				current.source = 'path';
			}
		} else if (current) {
			const field = /^ {2}(version|resolved|resolution):?\s+(.*)$/.exec(line);
			if (!field) {
				continue;
			}
			const value = unquote(field[2].trim());
			if (field[1] === 'version') {
				current.version = value;
			} else if (field[1] === 'resolved') {
				Object.assign(current, resolvedSource(value));
			} else {
				const target = nameAt(value)[1];
				Object.assign(current, /^(npm|virtual|patch):/.test(target) ? {} : resolvedSource(target));
			}
		}
	}
	flush();
	return out.packages;
}

/** JSON with trailing commas, as bun.lock is. */
function parseLoose(text) {
	return JSON.parse(text.replace(/("(?:\\.|[^"\\])*"?)|,(?=\s*[\]}])|\/\/[^\n]*/g, (match, string) => string ?? ''));
}

function bunLock(text) {
	const out = builder('npm');
	for (const [key, entry] of Object.entries(parseLoose(text).packages ?? {})) {
		if (!Array.isArray(entry) || typeof entry[0] !== 'string') {
			continue;
		}
		const [name, version] = nameAt(entry[0]);
		const source = /^(workspace|file|link):|^\.{0,2}\//.test(version) ? { source: 'path' } : /^(git|github|https?)[+:]/.test(version) ? resolvedSource(version) : resolvedSource(typeof entry[1] === 'string' ? entry[1] : '');
		out.add(name, version, { ...source, top: key === name });
	}
	return out.packages;
}

/** Cargo.lock, uv.lock and poetry.lock are all `[[package]]` arrays. */
function tomlLock(ecosystem) {
	return text => {
		const out = builder(ecosystem);
		for (const entry of parseToml(text).package ?? []) {
			const source = entry.source;
			let found = {};
			if (ecosystem === 'cargo') {
				if (!source) {
					found = { source: 'path' };
				} else if (source.startsWith('git+')) {
					found = { source: 'git', url: source.slice(4) };
				} else {
					found = registrySource('cargo', source);
				}
			} else if (source?.git || source?.type === 'git') {
				found = { source: 'git', url: source.git ?? source.url };
			} else if (source?.type === 'legacy') {
				found = registrySource('python', source.url);
			} else if (source?.url || source?.type === 'url') {
				found = { source: 'url', url: source.url };
			} else if (source?.editable || source?.virtual || source?.directory || source?.path || source?.type === 'directory' || source?.type === 'file') {
				found = { source: 'path' };
			}
			if (ecosystem === 'python' && !found.source) {
				// uv names the archives apart from the index they are listed in.
				const urls = [source?.registry, entry.sdist?.url, ...(Array.isArray(entry.wheels) ? entry.wheels.map(wheel => wheel.url) : [])];
				found = urls.map(url => registrySource('python', url)).find(answer => answer.source) ?? {};
			}
			out.add(entry.name, String(entry.version ?? ''), found);
		}
		return out.packages;
	};
}

function swiftResolved(text) {
	const json = JSON.parse(text);
	const out = builder('swift');
	for (const pin of json.pins ?? json.object?.pins ?? []) {
		const url = pin.location ?? pin.repositoryURL;
		const name = pin.identity ?? (url ? swiftIdentity(url) : pin.package);
		out.add(name, pin.state?.version ?? '', {});
		const entry = out.packages.get(String(name).toLowerCase());
		if (entry && url) {
			entry.url = clean(url);
		}
	}
	return out.packages;
}

function gemfileLock(text) {
	const out = builder('ruby');
	let section = '';
	let remote = '';
	for (const line of text.split('\n')) {
		if (/^\S/.test(line)) {
			section = line.trim();
			remote = '';
			continue;
		}
		if (line.startsWith('  remote:')) {
			remote = line.slice(9).trim();
			continue;
		}
		const spec = /^ {4}([\w.-]+) \(([^)]+)\)/.exec(line);
		if (spec && ['GEM', 'GIT', 'PATH'].includes(section)) {
			const found = section === 'GIT' ? { source: 'git', url: remote } : section === 'PATH' ? { source: 'path' } : registrySource('ruby', remote);
			out.add(spec[1], spec[2], found);
		}
	}
	return out.packages;
}

function composerLock(text) {
	const json = JSON.parse(text);
	const out = builder('php');
	for (const entry of [...(json.packages ?? []), ...(json['packages-dev'] ?? [])]) {
		const found = entry.dist?.type === 'path' ? { source: 'path' } : registrySource('php', entry.dist?.url ?? entry.source?.url);
		out.add(entry.name, String(entry.version ?? '').replace(/^v/, ''), found);
	}
	return out.packages;
}

const PARSERS = {
	'package-lock.json': npmLock,
	'npm-shrinkwrap.json': npmLock,
	'pnpm-lock.yaml': pnpmLock,
	'yarn.lock': yarnLock,
	'bun.lock': bunLock,
	'Cargo.lock': tomlLock('cargo'),
	'uv.lock': tomlLock('python'),
	'poetry.lock': tomlLock('python'),
	'Package.resolved': swiftResolved,
	'Gemfile.lock': gemfileLock,
	'composer.lock': composerLock,
};

/** Packages by normalized name; undefined for a format that cannot be read (bun.lockb is binary). */
function parseLock(file, text) {
	const packages = PARSERS[file]?.(text);
	if (packages) {
		// Only these formats say which packages run scripts, so only between them can one be seen to gain one.
		packages.recordsScripts = /^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml)$/.test(file);
	}
	return packages;
}

module.exports = { parseLock, LOCK_FILES };
