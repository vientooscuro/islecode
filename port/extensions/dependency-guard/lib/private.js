'use strict';
// Which packages must not be named to a public registry: private scopes, private registries, and everything that
// does not come from a registry at all. Only registry settings are read from the config files, never tokens.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseToml } = require('./toml');
const { manifestKind } = require('./manifests');

const PUBLIC_HOSTS = /^(registry\.npmjs\.org|registry\.yarnpkg\.com|pypi\.org|pypi\.python\.org|index\.crates\.io|crates\.io|rubygems\.org|proxy\.golang\.org|repo\.packagist\.org|packagist\.org)$/;

function isPublic(url) {
	try {
		return PUBLIC_HOSTS.test(new URL(url.replace(/^(sparse|registry)\+/, '')).hostname);
	} catch {
		return false;
	}
}

const unquote = text => text.trim().replace(/^["']|["']$/g, '');

async function read(file) {
	try {
		const stat = await fs.promises.stat(file);
		return stat.isFile() && stat.size < 1024 * 1024 ? await fs.promises.readFile(file, 'utf8') : '';
	} catch {
		return '';
	}
}

const tomlOf = text => {
	try {
		return parseToml(text);
	} catch {
		return undefined;
	}
};

/** The rules of the project at `root` for the manifest folders `dirs`, with the person's own settings. */
async function privateRules(root, dirs, { home = os.homedir(), env = process.env } = {}) {
	const scopes = new Set();
	const blocked = new Map();
	const goPatterns = [];
	const block = (ecosystem, reason) => blocked.has(ecosystem) || blocked.set(ecosystem, reason);
	// A registry set anywhere between the root and a project applies to it.
	const folders = [...new Set([root, ...dirs.flatMap(dir => dir.split('/').map((_, i, parts) => path.join(root, ...parts.slice(0, i + 1))))])];
	const every = names => Promise.all(folders.flatMap(folder => names.map(name => read(path.join(folder, name)))));

	for (const text of [await read(path.join(home, '.npmrc')), ...(await every(['.npmrc']))]) {
		for (const line of text.split('\n')) {
			const scoped = /^\s*(@[\w.-]+):registry\s*=\s*(.+)$/.exec(line);
			const main = /^\s*registry\s*=\s*(.+)$/.exec(line);
			if (scoped && !isPublic(unquote(scoped[2]))) {
				scopes.add(scoped[1]);
			} else if (main && !isPublic(unquote(main[1]))) {
				block('npm', 'the npm registry is replaced in .npmrc');
			}
		}
	}
	for (const text of [await read(path.join(home, '.yarnrc.yml')), ...(await every(['.yarnrc.yml']))]) {
		const server = /^npmRegistryServer:\s*(.+)$/m.exec(text);
		if (server && !isPublic(unquote(server[1]))) {
			block('npm', 'the npm registry is replaced in .yarnrc.yml');
		}
		const section = /^npmScopes:\s*\n((?:[ \t]+.*\n?)*)/m.exec(text)?.[1] ?? '';
		for (const [, scope] of section.matchAll(/^ {2}["']?@?([\w.-]+)["']?:/gm)) {
			scopes.add(`@${scope}`);
		}
	}
	for (const text of [await read(path.join(home, '.bunfig.toml')), ...(await every(['bunfig.toml']))]) {
		const install = tomlOf(text)?.install;
		Object.keys(install?.scopes ?? {}).forEach(scope => scopes.add(scope.startsWith('@') ? scope : `@${scope}`));
		const registry = typeof install?.registry === 'string' ? install.registry : install?.registry?.url;
		if (registry && !isPublic(registry)) {
			block('npm', 'the npm registry is replaced in bunfig.toml');
		}
	}

	const pip = [path.join(home, '.pip/pip.conf'), path.join(home, '.config/pip/pip.conf'), path.join(home, 'Library/Application Support/pip/pip.conf'), ...(env.PIP_CONFIG_FILE ? [env.PIP_CONFIG_FILE] : [])];
	const pipTexts = [...(await Promise.all(pip.map(read))), ...(await every(['pip.conf', 'pip.ini']))];
	const indexes = [env.PIP_INDEX_URL, env.PIP_EXTRA_INDEX_URL, env.UV_INDEX_URL, env.UV_EXTRA_INDEX_URL, env.UV_DEFAULT_INDEX, env.UV_INDEX].filter(Boolean);
	for (const text of pipTexts) {
		indexes.push(...[...text.matchAll(/^\s*(?:extra-)?index-url\s*=\s*(\S+)/gm)].map(found => found[1]));
	}
	const listed = await Promise.all(folders.map(async folder => (await fs.promises.readdir(folder).catch(() => [])).filter(name => manifestKind(name) === 'requirements').map(name => path.join(folder, name))));
	for (const text of await Promise.all(listed.flat().map(read))) {
		indexes.push(...[...text.matchAll(/^\s*(?:-i|--index-url|--extra-index-url)[\s=]+(\S+)/gm)].map(found => found[1]));
	}
	for (const text of await every(['pyproject.toml', 'uv.toml'])) {
		const toml = tomlOf(text);
		const uv = toml?.tool?.uv ?? toml ?? {};
		indexes.push(...[uv['index-url'], ...[uv['extra-index-url'] ?? []].flat(), ...(uv.index ?? []).map(index => index.url)].filter(value => typeof value === 'string'));
		indexes.push(...(toml?.tool?.poetry?.source ?? []).map(source => source.url).filter(value => typeof value === 'string'));
	}
	if (indexes.some(url => !isPublic(url))) {
		block('python', 'a private Python package index is configured');
	}

	const cargoHome = env.CARGO_HOME ?? path.join(home, '.cargo');
	const cargoTexts = [await read(path.join(cargoHome, 'config.toml')), await read(path.join(cargoHome, 'config')), ...(await every(['.cargo/config.toml', '.cargo/config']))];
	if (cargoTexts.some(text => tomlOf(text)?.source?.['crates-io']?.['replace-with'])) {
		block('cargo', 'crates.io is replaced in the cargo config');
	}

	for (const value of [env.GOPRIVATE, env.GONOPROXY, env.GONOSUMDB]) {
		goPatterns.push(...(value ?? '').split(',').filter(Boolean));
	}
	const goEnv = await read(path.join(env.XDG_CONFIG_HOME ?? (process.platform === 'darwin' ? path.join(home, 'Library/Application Support') : path.join(home, '.config')), 'go/env'));
	for (const [, value] of goEnv.matchAll(/^(?:GOPRIVATE|GONOPROXY|GONOSUMDB)=(.+)$/gm)) {
		goPatterns.push(...value.split(',').filter(Boolean));
	}
	if (env.GOPROXY && !isPublic(env.GOPROXY.split(/[,|]/)[0]) && env.GOPROXY !== 'direct') {
		block('go', 'GOPROXY is not the public proxy');
	}

	for (const text of await every(['Gemfile'])) {
		for (const [, url] of text.matchAll(/^source\s+["']([^"']+)["']/gm)) {
			if (!isPublic(url)) {
				block('ruby', 'the Gemfile has a private source');
			}
		}
	}
	for (const text of await every(['composer.json'])) {
		let repositories;
		try {
			repositories = JSON.parse(text).repositories;
		} catch {
			continue;
		}
		if (repositories && Object.values(repositories).some(entry => entry && typeof entry === 'object')) {
			block('php', 'composer.json names repositories of its own');
		}
	}
	return { scopes, blocked, goPatterns };
}

/** GOPRIVATE's globs match a prefix of path elements. */
function goMatches(pattern, name) {
	const parts = pattern.replace(/\/+$/, '').split('/');
	const own = name.split('/');
	return own.length >= parts.length && parts.every((part, i) => new RegExp(`^${part.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`).test(own[i]));
}

/** Why a package is not to be named online, or undefined. */
function skipReason(rules, item) {
	const source = item.source === 'registry' ? item.lockSource ?? item.source : item.source;
	if (source === 'private' || (item.registry && item.registry !== 'swift')) {
		return 'it comes from a private registry';
	}
	// Swift packages are git repositories by design.
	if (source !== 'registry') {
		return `it does not come from a registry (${source})`;
	}
	if (item.ecosystem === 'npm' && item.name.startsWith('@') && rules.scopes.has(item.name.split('/')[0])) {
		return `the scope ${item.name.split('/')[0]} has a registry of its own`;
	}
	if (item.ecosystem === 'go' && rules.goPatterns.some(pattern => goMatches(pattern, item.name))) {
		return 'it matches GOPRIVATE';
	}
	if (item.ecosystem === 'swift' && !/^https:\/\/(github\.com|gitlab\.com)\//.test(item.url ?? '')) {
		return 'it is not a public GitHub or GitLab repository';
	}
	return rules.blocked.get(item.ecosystem);
}

module.exports = { privateRules, skipReason };
