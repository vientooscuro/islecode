'use strict';
// One server out of the entries of several agents, its differences, and what its tools cost in tokens.
const crypto = require('crypto');
const path = require('path');
const secrets = require('./secrets');

const AGENT_ORDER = ['claude', 'codex', 'cursor', 'vscode'];
const SCOPE_ORDER = ['local', 'project', 'user'];
const rank = entry => AGENT_ORDER.indexOf(entry.source.agent) * 10 + SCOPE_ORDER.indexOf(entry.source.scope);

const sorted = (map, key = k => k) => Object.entries(map).map(([k, v]) => [key(k), v]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** Everything that decides how the server is reached, in a fixed order. */
const canonical = config => [config.transport, config.command ?? '', config.args, config.cwd ?? '', config.url ?? '', sorted(config.env), sorted(config.headers, k => k.toLowerCase())];
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** What a person allows: the exact command, arguments, variables and folder, or the address, headers and host. */
const approvalKey = (entry, { root = '', host = '' } = {}) => {
	const exact = canonical(entry.config);
	// Which variables are expanded matters only where one is written.
	const { refs } = entry.config;
	return hash([exact, refs && JSON.stringify(exact).includes('${') ? [...refs].sort() : null, root, host]);
};
/** What a check's result belongs to. Codex starts a server with a bare environment, so its result is its own. */
const checkKey = entry => hash([canonical(entry.config), entry.source.agent === 'codex' && entry.config.transport === 'stdio']);

/** What the client would request; an address it could not, or that reads two ways, is like no other. */
function endpoint(config, unique) {
	if (config.url) {
		try {
			if (!secrets.isAmbiguousUrl(config.url)) {
				const url = new URL(config.url);
				return `url ${url.protocol}//${url.host}${url.pathname.replace(/(?<!\/)\/+$/, '')}${url.search}`;
			}
		} catch {
			// A variable stands where the parser wants an address.
			if (config.url.includes('${')) {
				return `url ${config.url.replace(/(?<!\/)\/+$/, '')}`;
			}
		}
		return `no ${unique}`;
	}
	return `run ${JSON.stringify([path.basename(config.command ?? ''), ...config.args])}`;
}

/** Entries of one name are one server; so are names that reach one endpoint and never share a file. */
function merge(entries) {
	const byName = new Map();
	for (const entry of entries) {
		byName.set(entry.name, [...(byName.get(entry.name) ?? []), entry]);
	}
	const groups = [];
	const byEndpoint = new Map();
	for (const group of byName.values()) {
		const keys = group.map(entry => endpoint(entry.config, `${entry.source.id}/${entry.name}`));
		const files = group.map(entry => entry.source.id);
		const host = keys.map(key => byEndpoint.get(key)).find(other => other && !other.some(entry => files.includes(entry.source.id)));
		const target = host ?? [];
		target.push(...group);
		if (!host) {
			groups.push(target);
		}
		keys.forEach(key => byEndpoint.set(key, target));
	}
	return groups
		.map(group => {
			group.sort((a, b) => rank(a) - rank(b));
			const names = [...new Set(group.map(entry => entry.name))];
			const agents = [...new Set(group.map(entry => entry.source.agent))];
			const effective = agents.map(agent => group.find(entry => entry.source.agent === agent));
			// A trailing slash is not worth a warning.
			const different = new Set(effective.map(({ config }) => JSON.stringify(canonical({ ...config, url: config.url?.replace(/(?<!\/)\/+$/, '') })))).size > 1;
			return { id: group.map(entry => `${entry.source.id}/${entry.name}`).join('+'), name: names[0], names, entries: group, agents, effective, different };
		})
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** Two entries as masked JSON for a diff: a hidden value that differs says so on the right. */
function compareText(left, right) {
	const render = (entry, other) => {
		const { config } = entry;
		const values = (map, mask, otherMap) =>
			Object.fromEntries(sorted(map).map(([key, value]) => [key, mask(value) + (otherMap && mask(value) !== value && Object.hasOwn(otherMap, key) && otherMap[key] !== value ? ' (another value)' : '')]));
		const args = secrets.maskArgs(config.args).map((arg, i) => arg + (other && arg !== config.args[i] && other.config.args[i] !== config.args[i] ? ' (another value)' : ''));
		const url = config.url && secrets.maskUrl(config.url);
		const shown = {
			type: config.transport,
			command: config.command && secrets.maskUrl(config.command),
			args: config.command ? args : undefined,
			cwd: config.cwd,
			url: url && url + (other && url !== config.url && other.config.url !== config.url ? ' (another value)' : ''),
			env: Object.keys(config.env).length ? values(config.env, secrets.maskValue, other?.config.env) : undefined,
			headers: Object.keys(config.headers).length ? values(config.headers, secrets.maskValue, other?.config.headers) : undefined,
		};
		return JSON.stringify(shown, undefined, 2) + '\n';
	};
	return [render(left), render(right, left)];
}

const toolTokens = tool => Math.ceil(JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }).length / 4);

/** The tools of a result that this entry loads: Codex can list the ones it takes. */
function loadedTools(entry, tools) {
	const { enabled_tools: only, disabled_tools: without } = entry.source.agent === 'codex' ? entry.raw : {};
	return tools.filter(tool => (!Array.isArray(only) || only.includes(tool.name)) && !(Array.isArray(without) && without.includes(tool.name)));
}

const sum = tools => tools.reduce((total, tool) => total + tool.tokens, 0);

/** Per agent, the tokens of the tools of the servers it loads for this project, and how many are not known. */
function agentTotals(servers, resultOf) {
	const totals = new Map();
	for (const server of servers) {
		for (const entry of server.effective) {
			if (entry.disabled) {
				continue;
			}
			const total = totals.get(entry.source.agent) ?? { agent: entry.source.agent, tokens: 0, known: 0, unknown: 0 };
			const result = resultOf(entry);
			if (result?.status === 'ok') {
				total.tokens += sum(loadedTools(entry, result.tools));
				total.known++;
			} else {
				total.unknown++;
			}
			totals.set(total.agent, total);
		}
	}
	return AGENT_ORDER.map(agent => totals.get(agent)).filter(Boolean);
}

function formatTokens(tokens) {
	if (tokens < 1000) {
		return `~${tokens}`;
	}
	return `~${(tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`;
}

module.exports = { AGENT_ORDER, merge, approvalKey, checkKey, compareText, toolTokens, loadedTools, sum, agentTotals, formatTokens };
