'use strict';
// Claude Code's settings files merged the way it merges them: rules from every file, deny before ask before allow,
// and for single values managed over local over shared project over user.
const path = require('path');
const { nodeAt, find } = require('./jsonc');
const { readJson, lineAt, isObject } = require('./files');
const { parseRule, covers, words, mayNeverMatch, DOCUMENTED, looksAbsolute, opens } = require('./rules');
const { visible, clip } = require('./text');

const SCOPES = [
	['managed', 'managed settings'],
	['local', 'project local'],
	['project', 'project shared'],
	['user', 'user'],
	['state', '~/.claude.json'],
];
const LABELS = Object.fromEntries(SCOPES);
const LISTS = ['allow', 'ask', 'deny'];
const HELPERS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper', 'customHeadersHelper', 'policyHelper', 'processWrapper', 'sshHostCommands'];
// A repository cannot turn these on.
const PERSONAL_MODES = new Set(['auto', 'bypassPermissions']);
const NESTED_HELPERS = ['statusLine', 'subagentStatusLine', 'fileSuggestion'];

const at = (file, keys) => {
	const node = nodeAt(file.node, keys);
	return node ? lineAt(file.text, node.s) : 0;
};
const source = (scope, file, line) => ({ scope, label: LABELS[scope], path: file.file, line });
const strings = value => (Array.isArray(value) ? value.filter(item => typeof item === 'string') : []);

/** Every command a settings object or a hooks file runs: `{ name, command, keys }`. */
function commands(data) {
	const found = [];
	for (const key of HELPERS) {
		if (data[key] !== undefined && data[key] !== null) {
			found.push({ name: key, command: typeof data[key] === 'string' ? data[key] : JSON.stringify(data[key]), keys: [key] });
		}
	}
	for (const key of NESTED_HELPERS) {
		if (typeof data[key]?.command === 'string') {
			found.push({ name: key, command: data[key].command, keys: [key, 'command'] });
		}
	}
	for (const [event, matchers] of Object.entries(isObject(data.hooks) ? data.hooks : {})) {
		(Array.isArray(matchers) ? matchers : []).forEach((entry, i) => {
			// Claude Code nests the hooks under a matcher, Cursor lists them directly.
			const nested = Array.isArray(entry?.hooks);
			(nested ? entry.hooks : [entry]).forEach((hook, j) => {
				const command = hook?.command ?? hook?.url ?? hook?.prompt;
				if (typeof command === 'string') {
					const matcher = typeof entry.matcher === 'string' && entry.matcher ? ` (${entry.matcher})` : '';
					const what = hook.url !== undefined ? 'HTTP hook' : hook.prompt !== undefined && hook.command === undefined ? 'prompt hook' : 'hook';
					found.push({ name: `${event} ${what}${matcher}`, command: [command, ...strings(hook.args)].join(' '), keys: nested ? ['hooks', event, i, 'hooks', j] : ['hooks', event, i] });
				}
			});
		});
	}
	return found;
}

function paths(root, env) {
	return {
		managed: env.managed,
		local: path.join(root, '.claude', 'settings.local.json'),
		project: path.join(root, '.claude', 'settings.json'),
		user: path.join(env.claudeHome ?? path.join(env.home, '.claude'), 'settings.json'),
		// With CLAUDE_CONFIG_DIR set, Claude Code keeps .claude.json inside it.
		state: path.join(env.claudeHome ?? env.home, '.claude.json'),
	};
}

async function read(root, env, errors) {
	const files = paths(root, env);
	const result = {};
	await Promise.all(Object.entries(files).map(async ([scope, file]) => {
		// ~/.claude.json holds every project's history and grows large.
		result[scope] = await readJson(file, errors, scope === 'state' ? 64 * 1024 * 1024 : undefined, scope === 'local' || scope === 'project' ? root : undefined);
	}));
	return result;
}

const ancestors = root => {
	const found = [root];
	for (let dir = path.dirname(root); dir !== found[found.length - 1]; dir = path.dirname(dir)) {
		found.push(dir);
	}
	return found;
};

function entries(files) {
	const all = [];
	for (const [scope] of SCOPES) {
		const file = files[scope];
		if (!file || scope === 'state') {
			continue;
		}
		for (const kind of LISTS) {
			const items = file.data.permissions?.[kind];
			(Array.isArray(items) ? items : []).forEach((text, index) => {
				if (typeof text === 'string') {
					all.push({ list: kind, rule: parseRule(text), source: source(scope, file, at(file, ['permissions', kind, index])) });
				}
			});
		}
	}
	return all;
}

function evaluate(root, files) {
	const state = files.state;
	const projects = isObject(state?.data.projects) ? state.data.projects : {};
	const own = Object.hasOwn(projects, root) ? projects[root] : undefined;
	// Trust is inherited from a trusted parent folder.
	const trusted = ancestors(root).some(dir => Object.hasOwn(projects, dir) && projects[dir]?.hasTrustDialogAccepted === true);
	const all = entries(files);
	strings(own?.allowedTools).forEach(text => all.push({ list: 'allow', rule: parseRule(text), source: source('state', state, at(state, ['projects', root, 'allowedTools'])) }));

	const value = (key, takes = () => true) => {
		for (const [scope] of SCOPES) {
			const file = scope === 'state' ? undefined : files[scope];
			const found = key.reduce((node, part) => node?.[part], file?.data);
			if (found !== undefined && takes(found, scope)) {
				return { value: found, source: source(scope, file, at(file, key)) };
			}
		}
		return undefined;
	};
	const union = key => SCOPES.flatMap(([scope]) => {
		const file = scope === 'state' ? undefined : files[scope];
		return strings(key.reduce((node, part) => node?.[part], file?.data)).map((item, i) => ({ value: item, source: source(scope, file, at(file, [...key, i])) }));
	});

	const denies = all.filter(entry => entry.list === 'deny');
	const asks = all.filter(entry => entry.list === 'ask');
	const stops = [...denies, ...asks];
	const blocked = command => stops.some(entry => covers(entry.rule, { text: '', tool: 'Bash', spec: command }));

	const dead = [];
	const merged = new Map();
	for (const entry of all) {
		if (entry.list !== 'allow') {
			const reason = mayNeverMatch(entry.rule, entry.list);
			if (reason) {
				dead.push({ ...entry, reason, sure: DOCUMENTED.has(reason) });
			}
			continue;
		}
		const stop = stops.find(other => covers(other.rule, entry.rule));
		const reason = mayNeverMatch(entry.rule, 'allow') ?? (stop && `the ${stop.list} rule ${visible(stop.rule.text)} in ${stop.source.label} wins`);
		if (reason) {
			dead.push({ ...entry, reason, by: stop?.source.scope, sure: Boolean(stop) || DOCUMENTED.has(reason) });
			continue;
		}
		let row = merged.get(entry.rule.text);
		if (!row) {
			const except = stops.filter(other => covers(entry.rule, other.rule)).map(other => visible(other.rule.text));
			merged.set(entry.rule.text, row = { list: 'allow', agent: 'claude', rule: entry.rule.text, parsed: entry.rule, title: words(entry.rule), sources: [], except, opening: opens(entry.rule, blocked) });
		}
		row.sources.push(entry.source);
	}

	const runs = [...merged.values()];
	const extra = (title, found, detail) => runs.push({ list: 'other', agent: 'claude', title, detail, sources: [found] });

	const mode = value(['permissions', 'defaultMode'], (found, scope) => !(PERSONAL_MODES.has(found) && (scope === 'project' || scope === 'local')));
	const bypassOff = SCOPES.some(([scope]) => files[scope]?.data.permissions?.disableBypassPermissionsMode === 'disable');
	const bypass = mode?.value === 'bypassPermissions' && !bypassOff;
	if (bypass) {
		extra('Everything, without any prompt', mode.source, 'defaultMode is bypassPermissions');
	} else if (mode?.value === 'acceptEdits') {
		extra('Edit files in this project, and move or delete them with mkdir, mv, cp, rm and sed', mode.source, 'defaultMode is acceptEdits');
	} else if (mode?.value === 'auto') {
		extra('Whatever auto mode lets through', mode.source, 'defaultMode is auto');
	} else if (!mode) {
		extra('Whatever auto mode lets through, in recent versions', { scope: 'default', label: 'no defaultMode set' }, 'Recent versions start interactive sessions in auto mode unless defaultMode says otherwise');
	}
	const sandbox = value(['sandbox', 'enabled']);
	if (sandbox?.value === true) {
		if (value(['sandbox', 'autoAllowBashIfSandboxed'])?.value !== false) {
			extra('Any sandboxed command', sandbox.source, 'sandbox.autoAllowBashIfSandboxed is on by default');
		}
		for (const domain of union(['sandbox', 'network', 'allowedDomains'])) {
			extra(`Network from the sandbox to ${clip(visible(domain.value), 120)}`, domain.source);
		}
		for (const command of union(['sandbox', 'excludedCommands'])) {
			extra(`Outside the sandbox: ${clip(visible(command.value), 120)}`, command.source, 'excludedCommands: the usual rules still decide whether it asks');
		}
	}
	for (const dir of union(['permissions', 'additionalDirectories'])) {
		extra(`Read files in ${clip(visible(dir.value), 120)}`, dir.source, 'additionalDirectories: edits there follow the permission mode');
	}
	const allServers = value(['enableAllProjectMcpServers']);
	if (allServers?.value === true) {
		extra('Start all project MCP servers', allServers.source, 'enableAllProjectMcpServers');
	}
	// Hooks and helpers of the person's own files; the repository's are listed with what it brings.
	for (const scope of ['managed', 'local', 'user']) {
		for (const found of files[scope] ? commands(files[scope].data) : []) {
			extra(`Runs ${visible(found.name)}`, source(scope, files[scope], at(files[scope], found.keys)), found.command);
		}
	}
	return { runs, paths: all.filter(entry => looksAbsolute(entry.rule)), dead, denies, asks, mode, bypass, trusted, allServers, present: Object.values(files).some(Boolean) };
}

module.exports = { read, evaluate, commands, paths, LABELS, at, find };
