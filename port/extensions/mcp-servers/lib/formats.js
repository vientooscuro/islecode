'use strict';
// Each agent's file and format: where its servers are, what an entry means, how to write one and how to change it.
const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');
const jsonc = require('./jsonc');
const toml = require('./toml');
const secrets = require('./secrets');
const { inside } = require('./write');

const AGENTS = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', vscode: 'VS Code' };
const SCOPES = { local: 'Local', project: 'Project', user: 'User' };
const MAX_FILE = 64 * 1024 * 1024;
const CONNECTION_KEYS = ['type', 'command', 'args', 'env', 'env_vars', 'url', 'headers', 'http_headers', 'env_http_headers', 'bearer_token_env_var', 'cwd'];
const { put } = jsonc;

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const mapValues = (object, fn) => {
	const result = {};
	for (const [key, value] of Object.entries(isObject(object) ? object : {})) {
		put(result, key, fn(value, key));
	}
	return result;
};

function realPath(file) {
	try {
		return fs.realpathSync(file);
	} catch {
		return file;
	}
}

/** The files the agents read for the project at `root` (which may be absent). */
function sources({ root, home, env = {} }) {
	const short = file => (file.startsWith(home + path.sep) ? '~' + file.slice(home.length) : file);
	const list = [];
	const add = (agent, scope, file, keyPath, kind = 'json') => {
		const label = scope === 'project' ? path.relative(root, file) : short(file);
		list.push({ id: `${agent}.${scope}`, agent, scope, file, label, keyPath, kind, root });
	};
	const claudeJson = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(home, '.claude.json');
	const codexHome = env.CODEX_HOME || path.join(home, '.codex');
	// A project that is the home folder would list the user files twice.
	const project = root && realPath(root) !== realPath(home) ? root : undefined;
	if (project) {
		add('claude', 'local', claudeJson, ['projects', project, 'mcpServers']);
		add('claude', 'project', path.join(project, '.mcp.json'), ['mcpServers']);
		add('codex', 'project', path.join(project, '.codex', 'config.toml'), ['mcp_servers'], 'toml');
		add('cursor', 'project', path.join(project, '.cursor', 'mcp.json'), ['mcpServers']);
		add('vscode', 'project', path.join(project, '.vscode', 'mcp.json'), ['servers']);
	}
	add('claude', 'user', claudeJson, ['mcpServers']);
	add('codex', 'user', path.join(codexHome, 'config.toml'), ['mcp_servers'], 'toml');
	add('cursor', 'user', path.join(home, '.cursor', 'mcp.json'), ['mcpServers']);
	return list;
}

/** The text of a file, undefined when there is none. A file of the project `root` may not be a link out of it. */
async function readText(file, root) {
	let stat;
	let target = file;
	try {
		target = await fs.promises.realpath(file);
		stat = await fs.promises.stat(target);
	} catch (error) {
		if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
			return undefined;
		}
		throw new Error(`cannot be read (${error.code})`);
	}
	if (root && !inside(target, realPath(root))) {
		throw new Error('is a link that leads out of the project');
	}
	if (!stat.isFile() || stat.size > MAX_FILE) {
		throw new Error('is not a file of a readable size');
	}
	return fs.promises.readFile(target, 'utf8');
}

function parseText(kind, text) {
	if (kind === 'toml') {
		return toml.toObject(toml.parse(text));
	}
	if (!text.trim()) {
		return {};
	}
	return jsonc.valueOf(text, jsonc.parse(text));
}

const at = (data, keys) => keys.reduce((node, key) => (isObject(node) && Object.hasOwn(node, key) ? node[key] : undefined), data);

const fromEnvSyntax = value => String(value).replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, '${$1}');

/**
 * What an entry means: `{ transport, command, args, cwd, url, env, headers, refs }`, references written `${NAME}`.
 * `refs` is null when the agent expands every value, else the env and header names it takes from the environment.
 */
function readConfig(agent, raw) {
	const value = agent === 'cursor' || agent === 'vscode' ? fromEnvSyntax : String;
	const config = {
		transport: typeof raw.url === 'string' ? (raw.type === 'sse' ? 'sse' : 'http') : 'stdio',
		command: typeof raw.command === 'string' ? value(raw.command) : undefined,
		args: Array.isArray(raw.args) ? raw.args.map(value) : [],
		cwd: typeof raw.cwd === 'string' ? value(raw.cwd) : undefined,
		url: typeof raw.url === 'string' ? value(raw.url) : undefined,
		env: mapValues(raw.env, value),
		headers: mapValues(agent === 'codex' ? raw.http_headers : raw.headers, value),
		refs: null,
	};
	if (agent === 'codex') {
		const refs = new Set();
		for (const item of Array.isArray(raw.env_vars) ? raw.env_vars : []) {
			const name = typeof item === 'string' ? item : item?.name;
			if (typeof name === 'string' && !Object.hasOwn(config.env, name)) {
				put(config.env, name, `\${${name}}`);
				refs.add(`env:${name}`);
			}
		}
		for (const [header, name] of Object.entries(isObject(raw.env_http_headers) ? raw.env_http_headers : {})) {
			put(config.headers, header, `\${${name}}`);
			refs.add(`header:${header}`);
		}
		if (typeof raw.bearer_token_env_var === 'string') {
			put(config.headers, 'Authorization', `Bearer \${${raw.bearer_token_env_var}}`);
			refs.add('header:Authorization');
		}
		config.refs = refs;
	}
	return config;
}

/** Names Claude Code has switched off, with the file that says so. */
async function claudeDisabled(root, home, claudeData) {
	const project = root ? claudeData?.projects?.[root] : undefined;
	const mcpjson = new Map();
	const any = new Map();
	const note = (map, names, where) => {
		for (const name of Array.isArray(names) ? names : []) {
			map.set(name, [...(map.get(name) ?? []), where]);
		}
	};
	const files = [{ id: 'user', file: path.join(home, '.claude', 'settings.json') }];
	if (root) {
		files.push({ id: 'shared', file: path.join(root, '.claude', 'settings.json') }, { id: 'local', file: path.join(root, '.claude', 'settings.local.json') });
	}
	for (const { id, file } of files) {
		try {
			const text = await readText(file, id === 'user' ? undefined : root);
			note(mcpjson, text && parseText('json', text).disabledMcpjsonServers, id);
		} catch {
			// A broken settings file is Claude Code's to report.
		}
	}
	note(mcpjson, project?.disabledMcpjsonServers, 'state');
	note(any, project?.disabledMcpServers, 'agent');
	return { mcpjson, any };
}

/** Every entry of every source, and the files that could not be read. */
async function load(options) {
	const list = sources(options);
	const texts = new Map();
	const entries = [];
	const problems = [];
	for (const source of list) {
		if (!texts.has(source.file)) {
			try {
				const text = await readText(source.file, source.scope === 'project' ? source.root : undefined);
				texts.set(source.file, { data: text === undefined ? undefined : parseText(source.kind, text) });
			} catch (error) {
				texts.set(source.file, { error: error.message });
				problems.push({ source, message: error.message });
			}
		}
	}
	// Claude Code keys its projects by the path it was started in, which may be the real one.
	const claudeData = list.map(s => (s.id === 'claude.user' ? texts.get(s.file).data : undefined)).find(Boolean);
	let projectKey = options.root;
	if (projectKey && !claudeData?.projects?.[projectKey] && claudeData?.projects?.[realPath(projectKey)]) {
		projectKey = realPath(projectKey);
	}
	const disabled = await claudeDisabled(projectKey, options.home, claudeData);
	for (const source of list) {
		if (source.id === 'claude.local') {
			source.keyPath = ['projects', projectKey, 'mcpServers'];
		}
		const servers = at(texts.get(source.file).data ?? {}, source.keyPath);
		for (const [name, raw] of Object.entries(isObject(servers) ? servers : {})) {
			if (!isObject(raw) || (typeof raw.command !== 'string' && typeof raw.url !== 'string')) {
				continue;
			}
			const entry = { source, name, raw, config: readConfig(source.agent, raw), disabled: false, canToggle: false };
			if (source.agent === 'codex') {
				entry.disabled = raw.enabled === false;
				entry.canToggle = true;
			} else if (source.agent === 'claude') {
				const by = [...(disabled.any.get(name) ?? []), ...(source.scope === 'project' ? (disabled.mcpjson.get(name) ?? []) : [])];
				entry.disabled = by.length > 0;
				entry.disabledBy = by;
				// Only .mcp.json servers have a documented switch, and a committed or user setting is not ours to undo.
				entry.canToggle = source.scope === 'project' && by.every(where => where === 'local' || where === 'state');
			}
			entries.push(entry);
		}
	}
	return { sources: list, entries, problems, projectKey };
}

const REF = /\$\{(?:(workspaceFolder)|([A-Za-z_][A-Za-z0-9_]*)(:-[^}]*)?|(input):[^}]*)\}/g;

/** `config` as the raw entry of `target`'s format. Throws with the reason when the format cannot say it. */
function toTarget(config, target) {
	const { agent, scope } = target;
	const name = AGENTS[agent];
	const convert = (value, where) =>
		String(value).replace(REF, (all, folder, variable, fallback, input) => {
			if (input) {
				throw new Error(`it asks for a VS Code input, which ${name} does not have`);
			}
			if (folder) {
				if (agent === 'cursor' || agent === 'vscode') {
					return all;
				}
				// Every agent starts a project's server in the project folder.
				if (scope === 'project') {
					return '.';
				}
				throw new Error(`it uses \${workspaceFolder}, which a ${name} user configuration cannot express`);
			}
			if (agent === 'codex') {
				throw new Error(`Codex does not expand variables in ${where}`);
			}
			if (agent === 'claude') {
				return all;
			}
			if (fallback) {
				throw new Error(`${name} has no default values for variables`);
			}
			return `\${env:${variable}}`;
		});
	const data = {};
	const fill = (key, value) => {
		if (value !== undefined && (typeof value !== 'object' || Object.keys(value).length)) {
			put(data, key, value);
		}
	};
	if (config.transport === 'sse' && agent === 'codex') {
		throw new Error('Codex does not support the SSE transport');
	}
	if (config.cwd !== undefined && agent !== 'codex' && agent !== 'vscode') {
		throw new Error(`it sets a working folder, which ${name} does not support`);
	}
	if (agent === 'claude' || agent === 'vscode') {
		fill('type', config.transport);
	} else if (agent === 'cursor' && config.transport === 'sse') {
		fill('type', 'sse');
	}
	if (config.transport === 'stdio') {
		fill('command', convert(config.command, 'the command'));
		fill('args', config.args.map(arg => convert(arg, 'arguments')));
		fill('cwd', config.cwd === undefined ? undefined : convert(config.cwd, 'the working folder'));
		if (agent === 'codex') {
			const variables = [];
			const literal = {};
			for (const [key, value] of Object.entries(config.env)) {
				if (value === `\${${key}}` && (!config.refs || config.refs.has(`env:${key}`))) {
					variables.push(key);
				} else {
					put(literal, key, config.refs && !config.refs.has(`env:${key}`) ? value : convert(value, `the variable ${key} unless it has the same name`));
				}
			}
			fill('env_vars', variables);
			fill('env', literal);
		} else {
			fill('env', mapValues(config.env, value => convert(value, 'env')));
		}
		return data;
	}
	if (secrets.isAmbiguousUrl(config.url)) {
		throw new Error('its URL holds a backslash or a control character');
	}
	fill('url', convert(config.url, 'the URL'));
	if (agent !== 'codex') {
		fill('headers', mapValues(config.headers, value => convert(value, 'headers')));
		return data;
	}
	const literal = {};
	const fromEnv = {};
	for (const [header, value] of Object.entries(config.headers)) {
		const isRef = !config.refs || config.refs.has(`header:${header}`);
		const bearer = /^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
		const plain = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
		if (isRef && bearer && header.toLowerCase() === 'authorization') {
			fill('bearer_token_env_var', bearer[1]);
		} else if (isRef && plain) {
			put(fromEnv, header, plain[1]);
		} else {
			put(literal, header, isRef ? convert(value, `the header ${header}`) : value);
		}
	}
	fill('http_headers', literal);
	fill('env_http_headers', fromEnv);
	return data;
}

const identifier = text => text.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^(?=\d)/, '_');

/** The literal secrets of `config`, and the same configuration with a `${NAME}` in the place of each. */
function referenced(config, server) {
	const names = [];
	const ref = name => {
		let unique = identifier(name);
		for (let index = 2; names.includes(unique); index++) {
			unique = `${identifier(name)}_${index}`;
		}
		names.push(unique);
		return `\${${unique}}`;
	};
	const literal = (map, key) => !config.refs || !config.refs.has(`${map}:${key}`);
	const env = mapValues(config.env, (value, key) => (literal('env', key) && secrets.isLiteralSecretEnv(key, value) ? ref(key) : value));
	const headers = mapValues(config.headers, (value, key) => {
		if (!literal('header', key) || !secrets.isLiteralSecretHeader(key, value)) {
			return value;
		}
		const bearer = /^Bearer /i.test(value);
		return (bearer ? 'Bearer ' : '') + ref(bearer ? `${server}_TOKEN` : `${server}_${key}`);
	});
	const args = [...config.args];
	for (const { index, start, end } of secrets.argSecrets(config.args).reverse()) {
		args[index] = args[index].slice(0, start) + ref(`${server}_SECRET`) + (end === undefined ? '' : args[index].slice(end));
	}
	let url = config.url;
	for (const part of secrets.urlSecrets(url ?? '').reverse()) {
		url = url.slice(0, part.start) + ref(`${server}_${part.name}`) + url.slice(part.end);
	}
	const refs = config.refs && new Set([...config.refs, ...Object.keys(env).filter(key => env[key] !== config.env[key]).map(key => `env:${key}`), ...Object.keys(headers).filter(key => headers[key] !== config.headers[key]).map(key => `header:${key}`)]);
	return { config: { ...config, env, headers, args, url, refs }, names };
}

/** A raw entry for display: every value that may be a secret is hidden. */
function maskData(raw) {
	const hideAll = value => {
		if (typeof value === 'string') {
			return secrets.HIDDEN;
		}
		return Array.isArray(value) ? value.map(hideAll) : isObject(value) ? mapValues(value, hideAll) : value;
	};
	const name = value => (typeof value === 'string' && !secrets.looksSecret(value) ? value : hideAll(value));
	return mapValues(raw, (value, key) => {
		if (key === 'url' && typeof value === 'string') {
			return secrets.maskUrl(value);
		}
		if (key === 'command' && typeof value === 'string') {
			return value.includes('://') ? secrets.maskUrl(value) : value;
		}
		if (key === 'args' && Array.isArray(value)) {
			return secrets.maskArgs(value);
		}
		if (key === 'env' || key === 'headers' || key === 'http_headers') {
			return mapValues(value, secrets.maskValue);
		}
		if (key === 'env_http_headers') {
			return mapValues(value, name);
		}
		if (key === 'env_vars' && Array.isArray(value)) {
			return value.map(name);
		}
		return ['type', 'cwd', 'bearer_token_env_var', 'enabled_tools', 'disabled_tools'].includes(key) ? (Array.isArray(value) ? value.map(name) : name(value)) : hideAll(value);
	});
}

/** The entry as the target's file would hold it, secrets hidden. */
function preview(source, name, raw) {
	if (raw === undefined) {
		return '';
	}
	const masked = maskData(raw);
	if (source.kind === 'toml') {
		return toml.formatServer(name, masked);
	}
	const entry = {};
	put(entry, name, masked);
	const wrapper = {};
	put(wrapper, source.keyPath[source.keyPath.length - 1], entry);
	return JSON.stringify(wrapper, undefined, 2) + '\n';
}

/** What `text` (the source's file) becomes: `op` is `{ set: raw }`, `{ remove: true }` or `{ enabled }`. Refuses a
 * file it cannot parse, and any result that would change something else. */
function edit(source, text, name, op) {
	const before = parseText(source.kind, text);
	const entryPath = [...source.keyPath, name];
	let result;
	if (source.kind === 'toml') {
		result = op.remove ? toml.removeServer(text, name) : op.set ? toml.setServer(text, name, op.set) : toml.setEnabled(text, name, op.enabled);
	} else {
		result = jsonc.set(text, entryPath, op.remove ? undefined : op.set);
	}
	const after = parseText(source.kind, result);
	const without = data => {
		const copy = structuredClone(data);
		const servers = at(copy, source.keyPath);
		if (servers) {
			delete servers[name];
		}
		// Objects the edit created or emptied on the way are not a change to anything else.
		for (let depth = source.keyPath.length; depth > 0; depth--) {
			const parent = at(copy, source.keyPath.slice(0, depth - 1));
			const node = parent?.[source.keyPath[depth - 1]];
			if (isObject(node) && !Object.keys(node).length) {
				delete parent[source.keyPath[depth - 1]];
			}
		}
		return copy;
	};
	const wanted = op.remove ? undefined : op.set;
	const got = at(after, entryPath);
	const meant = op.enabled === undefined ? isDeepStrictEqual(got, wanted) : got !== undefined && (got.enabled !== false) === op.enabled;
	if (!meant || !isDeepStrictEqual(without(before), without(after))) {
		throw new Error('the file is written in a way this edit cannot keep; edit it by hand');
	}
	return result;
}

/** The offset of the entry in `text`, for opening the file at it. */
function locate(source, text, name) {
	try {
		if (source.kind === 'toml') {
			const found = toml.parse(text).find(s => s.path[0] === 'mcp_servers' && s.path[1] === name);
			return found?.start ?? 0;
		}
		let node = jsonc.parse(text);
		node = jsonc.nodeAt(node, source.keyPath);
		return jsonc.find(node, name)?.s ?? 0;
	} catch (error) {
		return error.offset ?? 0;
	}
}

module.exports = { AGENTS, SCOPES, CONNECTION_KEYS, sources, load, readText, parseText, readConfig, toTarget, referenced, maskData, preview, edit, locate, realPath };
