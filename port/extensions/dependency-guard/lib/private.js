'use strict';
// Which packages must not be named to a public registry: private scopes, private registries, and everything that
// does not come from a registry at all. Only registry settings are read from the config files, never tokens.
// A config that is there and cannot be understood blocks its ecosystem: what it hides is unknown.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseToml } = require('./toml');
const { manifestKind } = require('./manifests');
const { isPublic, hostOf } = require('./hosts');
const { readBounded } = require('./files');

const MAX_CONFIG = 1024 * 1024;

const unquote = text => text.trim().replace(/^["']|["']$/g, '');

/** The settings of an INI file as pip writes it: a value goes on over indented lines. Undefined when unreadable. */
function iniSettings(text) {
	const out = [];
	let current;
	for (const line of text.split('\n')) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('[')) {
			current = trimmed.startsWith('[') ? undefined : current;
			continue;
		}
		if (/^\s/.test(line) && current) {
			current[1] += ` ${trimmed}`;
			continue;
		}
		const at = trimmed.search(/[=:]/);
		if (at < 1) {
			return undefined;
		}
		out.push((current = [trimmed.slice(0, at).trim().toLowerCase(), trimmed.slice(at + 1).trim()]));
	}
	return out;
}

/** The project's files as the working tree has them. */
const workspace = root => ({
	read: file => readBounded(file, { within: root, max: MAX_CONFIG }),
	list: folder => fs.promises.readdir(folder).catch(() => []),
});

/**
 * The rules of the project at `root` for the manifest folders `dirs`, with the person's own settings. `project` reads
 * the repository's files. `hosts` of the answer are the registry hosts any of them configures.
 */
async function privateRules(root, dirs, { home = os.homedir(), env = process.env, project = workspace(root) } = {}) {
	const scopes = new Set();
	const blocked = new Map();
	const hosts = new Set();
	const goPatterns = [];
	const block = (ecosystem, reason) => blocked.has(ecosystem) || blocked.set(ecosystem, reason);
	// A registry set anywhere between the root and a project applies to it.
	const folders = [...new Set([root, ...dirs.flatMap(dir => dir.split('/').map((_, i, parts) => path.join(root, ...parts.slice(0, i + 1))))])];

	const taken = (result, ecosystem, file) => {
		if (result?.problem) {
			block(ecosystem, `${path.basename(file)} could not be read`);
		}
		return result?.text;
	};
	/** The texts of the person's own files and of the project's files of these names. */
	async function configs(ecosystem, own, names = []) {
		const found = await Promise.all([
			...own.filter(Boolean).map(async file => taken(await readBounded(file, { max: MAX_CONFIG }), ecosystem, file)),
			...folders.flatMap(folder => names.map(async name => taken(await project.read(path.join(folder, name)), ecosystem, name))),
		]);
		return found.filter(text => text !== undefined);
	}
	const toml = (text, ecosystem, name) => {
		try {
			return parseToml(text);
		} catch {
			block(ecosystem, `${name} could not be parsed`);
			return undefined;
		}
	};
	/** Notes a configured registry and tells whether it is the public one. */
	const registry = url => {
		const value = unquote(String(url));
		const host = hostOf(value);
		if (host) {
			hosts.add(host);
		}
		return isPublic(value);
	};

	for (const value of [env.npm_config_registry, env.NPM_CONFIG_REGISTRY]) {
		if (value && !registry(value)) {
			block('npm', 'the npm registry is replaced in the environment');
		}
	}
	const npmrc = [path.join(home, '.npmrc'), env.NPM_CONFIG_USERCONFIG, env.npm_config_userconfig];
	for (const text of await configs('npm', npmrc, ['.npmrc'])) {
		for (const line of text.split('\n')) {
			const at = line.indexOf('=');
			const key = line.slice(0, at).trim();
			if (at < 1 || !key.endsWith('registry')) {
				continue;
			}
			const scope = key.endsWith(':registry') ? key.slice(0, -':registry'.length) : undefined;
			if ((scope || key === 'registry') && !registry(line.slice(at + 1))) {
				scope ? scopes.add(scope) : block('npm', 'the npm registry is replaced in .npmrc');
			}
		}
	}
	// Yarn 1 writes `key "value"` lines.
	for (const text of await configs('npm', [path.join(home, '.yarnrc')], ['.yarnrc'])) {
		for (const line of text.split('\n')) {
			const [key, ...rest] = line.trim().split(/\s+/);
			const name = unquote(key ?? '');
			if (name !== 'registry' && !name.endsWith(':registry')) {
				continue;
			}
			if (!registry(rest.join(' '))) {
				name === 'registry' ? block('npm', 'the npm registry is replaced in .yarnrc') : scopes.add(name.slice(0, -':registry'.length));
			}
		}
	}
	for (const text of await configs('npm', [path.join(home, '.yarnrc.yml')], ['.yarnrc.yml'])) {
		let section = '';
		for (const line of text.split('\n')) {
			if (!line.trim() || line.trim().startsWith('#')) {
				continue;
			}
			const indent = line.length - line.trimStart().length;
			const at = line.indexOf(':');
			const key = unquote(line.slice(0, at));
			const value = line.slice(at + 1).trim();
			if (indent === 0) {
				section = key;
			} else if (indent === 2 && section === 'npmScopes') {
				scopes.add(`@${key.replace(/^@/, '')}`);
			}
			if (at > 0 && /npmRegistryServer|npmPublishRegistry/.test(key) && !registry(value) && section !== 'npmScopes') {
				block('npm', 'the npm registry is replaced in .yarnrc.yml');
			}
		}
	}
	for (const text of await configs('npm', [path.join(home, '.bunfig.toml')], ['bunfig.toml'])) {
		const install = toml(text, 'npm', 'bunfig.toml')?.install;
		for (const [scope, value] of Object.entries(install?.scopes ?? {})) {
			scopes.add(scope.startsWith('@') ? scope : `@${scope}`);
			const url = typeof value === 'string' ? value : value?.url;
			if (url) {
				registry(url);
			}
		}
		const url = typeof install?.registry === 'string' ? install.registry : install?.registry?.url;
		if (url && !registry(url)) {
			block('npm', 'the npm registry is replaced in bunfig.toml');
		}
	}

	// Every index a value lists is tried: one that is private hides which names are.
	const index = value => {
		for (const url of String(value).split(/\s+/).filter(Boolean)) {
			if (!registry(url)) {
				block('python', 'a private Python package index is configured');
			}
		}
	};
	[env.PIP_INDEX_URL, env.PIP_EXTRA_INDEX_URL, env.UV_INDEX_URL, env.UV_EXTRA_INDEX_URL, env.UV_DEFAULT_INDEX, env.UV_INDEX]
		.filter(Boolean)
		// uv writes a named index as `name=url`.
		.forEach(value => index(value.split(/\s+/).map(part => part.replace(/^[\w-]+=/, '')).join(' ')));
	const pip = [path.join(home, '.pip/pip.conf'), path.join(home, '.config/pip/pip.conf'), path.join(home, 'Library/Application Support/pip/pip.conf'), env.PIP_CONFIG_FILE];
	for (const text of await configs('python', pip, ['pip.conf', 'pip.ini'])) {
		const settings = iniSettings(text);
		if (!settings) {
			block('python', 'pip.conf could not be parsed');
		}
		settings?.filter(([key]) => /^(extra[-_])?index[-_]url$/.test(key)).forEach(([, value]) => index(value));
	}
	const listed = await Promise.all(folders.map(async folder => (await project.list(folder)).filter(name => manifestKind(name) === 'requirements').map(name => path.join(folder, name))));
	for (const file of listed.flat()) {
		const text = taken(await project.read(file), 'python', file) ?? '';
		for (const line of text.split('\n')) {
			const option = /^\s*(?:-i|--index-url|--extra-index-url)(?:\s+|=)(.*)$/.exec(line.replace(/\s#.*$/, ''));
			if (option) {
				index(option[1]);
			}
		}
	}
	for (const name of ['pyproject.toml', 'uv.toml']) {
		for (const text of await configs('python', name === 'uv.toml' ? [path.join(home, '.config/uv/uv.toml')] : [], [name])) {
			const parsed = toml(text, 'python', name);
			const uv = parsed?.tool?.uv ?? parsed ?? {};
			const urls = [uv['index-url'], ...[uv['extra-index-url'] ?? []].flat(), ...(uv.index ?? []).map(entry => entry.url), ...(parsed?.tool?.poetry?.source ?? []).map(entry => entry.url)];
			urls.filter(value => typeof value === 'string').forEach(index);
		}
	}

	const cargoHome = env.CARGO_HOME ?? path.join(home, '.cargo');
	for (const text of await configs('cargo', [path.join(cargoHome, 'config.toml'), path.join(cargoHome, 'config')], ['.cargo/config.toml', '.cargo/config'])) {
		const config = toml(text, 'cargo', 'the cargo config');
		if (config?.source?.['crates-io']?.['replace-with']) {
			block('cargo', 'crates.io is replaced in the cargo config');
		}
		for (const entry of [...Object.values(config?.source ?? {}), ...Object.values(config?.registries ?? {})]) {
			const url = entry?.registry ?? entry?.index;
			if (url) {
				registry(url);
			}
		}
	}

	const goEnvFile = env.GOENV ?? path.join(env.XDG_CONFIG_HOME ?? (process.platform === 'darwin' ? path.join(home, 'Library/Application Support') : path.join(home, '.config')), 'go/env');
	const goSettings = [env];
	for (const text of await configs('go', [goEnvFile === 'off' ? undefined : goEnvFile])) {
		goSettings.push(Object.fromEntries(text.split('\n').filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')).trim(), line.slice(line.indexOf('=') + 1).trim()])));
	}
	// The environment and the file both count: whichever names more as private wins.
	for (const settings of goSettings) {
		for (const value of [settings.GOPRIVATE, settings.GONOPROXY, settings.GONOSUMDB]) {
			goPatterns.push(...(value ?? '').split(',').filter(Boolean));
		}
		for (const proxy of (settings.GOPROXY ?? '').split(/[,|]/).filter(Boolean)) {
			if (proxy !== 'direct' && proxy !== 'off' && !registry(proxy)) {
				block('go', 'GOPROXY is not the public proxy');
			}
		}
	}

	for (const text of await configs('ruby', [], ['Gemfile'])) {
		for (const [, url] of text.matchAll(/^\s*source[\s(]+["']([^"']+)["']/gm)) {
			if (!registry(url)) {
				block('ruby', 'the Gemfile has a private source');
			}
		}
	}
	for (const text of await configs('php', [], ['composer.json'])) {
		let repositories;
		try {
			repositories = JSON.parse(text).repositories;
		} catch {
			block('php', 'composer.json could not be parsed');
			continue;
		}
		const entries = Object.values(repositories ?? {}).filter(entry => entry && typeof entry === 'object');
		entries.forEach(entry => entry.url && registry(entry.url));
		if (entries.length) {
			block('php', 'composer.json names repositories of its own');
		}
	}
	return { scopes, blocked, goPatterns, hosts };
}

/** `*` and `?` within one path element, matched without a regular expression. */
function globMatches(glob, text) {
	let at = 0;
	let i = 0;
	let star = -1;
	let resume = 0;
	while (i < text.length) {
		if (glob[at] === '?' || glob[at] === text[i]) {
			at++;
			i++;
		} else if (glob[at] === '*') {
			star = at++;
			resume = i;
		} else if (star >= 0) {
			at = star + 1;
			i = ++resume;
		} else {
			return false;
		}
	}
	while (glob[at] === '*') {
		at++;
	}
	return at === glob.length;
}

/** GOPRIVATE's globs match a prefix of path elements. */
function goMatches(pattern, name) {
	const parts = pattern.split('/').filter(Boolean);
	const own = name.split('/');
	return own.length >= parts.length && parts.every((part, i) => globMatches(part, own[i]));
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
