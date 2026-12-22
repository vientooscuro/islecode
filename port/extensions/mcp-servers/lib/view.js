'use strict';
// The tree: one row per server, under it where each agent keeps it and what its tools cost.
const vscode = require('vscode');
const { AGENTS, SCOPES } = require('./formats');
const { maskUrl, maskArgs } = require('./secrets');
const { loadedTools, sum, formatTokens } = require('./model');

const ICONS = {
	checking: ['loading~spin'],
	ok: ['pass-filled', 'testing.iconPassed'],
	auth: ['key', 'list.warningForeground'],
	failed: ['error', 'testing.iconFailed'],
	none: ['circle-large-outline'],
	off: ['circle-slash'],
};
const WORST = ['checking', 'failed', 'auth', 'ok'];
const dot = parts => parts.filter(Boolean).join(' \u00b7 ');
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function icon(status) {
	const [id, color] = ICONS[status];
	return new vscode.ThemeIcon(id, color && new vscode.ThemeColor(color));
}

/** A command as a person would type it, hidden values hidden and nothing invisible. */
function commandLine(config) {
	const word = text => {
		const quoted = /^[\w\-./:=@,+%\u2022${}]+$/.test(text) ? text : JSON.stringify(text);
		return quoted.replace(/[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
	};
	return config.transport === 'stdio' ? [config.command.includes('://') ? maskUrl(config.command) : config.command, ...maskArgs(config.args)].map(word).join(' ') : word(maskUrl(config.url));
}

/** The entries a check of the server runs: one for each way an agent reaches it. */
function checkTargets(server, keyOf) {
	const enabled = server.effective.filter(entry => !entry.disabled);
	const unique = new Map();
	for (const entry of enabled.length ? enabled : server.entries.slice(0, 1)) {
		if (!unique.has(keyOf(entry))) {
			unique.set(keyOf(entry), entry);
		}
	}
	return [...unique.values()];
}

function statusText(result, entry) {
	if (!result) {
		return 'not checked';
	}
	if (result.status === 'ok') {
		const tools = loadedTools(entry, result.tools);
		return `${plural(tools.length, 'tool')}, ${formatTokens(sum(tools))} tokens`;
	}
	return { checking: 'checking...', auth: 'needs sign-in', failed: `failed: ${result.reason}` }[result.status];
}

function ago(ms) {
	const minutes = Math.round(ms / 60_000);
	if (minutes < 1) {
		return 'just now';
	}
	return minutes < 60 ? `${minutes} min ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} days ago`;
}

class ServersProvider {
	/** `state` is `{ servers, problems, resultOf(entry), keyOf(entry) }`. */
	constructor(state) {
		this.state = state;
		this.emitter = new vscode.EventEmitter();
		this.onDidChangeTreeData = this.emitter.event;
	}

	refresh() {
		this.emitter.fire(undefined);
	}

	/** The row's status over the ways the agents reach the server: the worst one, and the entry it is of. */
	status(server) {
		const results = checkTargets(server, this.state.keyOf).map(entry => ({ entry, result: this.state.resultOf(entry) }));
		for (const status of WORST) {
			const found = results.find(item => item.result?.status === status);
			if (found) {
				return found;
			}
		}
		return results[0];
	}

	getChildren(node) {
		if (!node) {
			return [...this.state.problems.map(problem => ({ type: 'problem', problem })), ...this.state.servers.map(server => ({ type: 'server', server }))];
		}
		if (node.type === 'server') {
			const { server } = node;
			const { entry, result } = this.status(server);
			const entries = server.entries.map(item => ({ type: 'entry', server, entry: item, primary: this.state.keyOf(entry) }));
			return result?.status === 'ok' ? [...entries, { type: 'tools', server, entry, result }] : entries;
		}
		if (node.type === 'entry') {
			const result = this.ownResult(node);
			return result?.status === 'ok' ? [{ type: 'tools', server: node.server, entry: node.entry, result }] : [];
		}
		if (node.type === 'tools') {
			return loadedTools(node.entry, node.result.tools)
				.toSorted((a, b) => b.tokens - a.tokens)
				.map((tool, index) => ({ type: 'tool', server: node.server, entry: node.entry, tool, index }));
		}
		return [];
	}

	/** An entry's own result, when it is not the one the server's row shows. */
	ownResult({ entry, primary }) {
		return this.state.keyOf(entry) === primary ? undefined : this.state.resultOf(entry);
	}

	getTreeItem(node) {
		const { None, Collapsed, Expanded } = vscode.TreeItemCollapsibleState;
		if (node.type === 'problem') {
			const { source, message } = node.problem;
			const item = new vscode.TreeItem(`Cannot Read ${source.label}`, None);
			item.id = `problem:${source.id}`;
			item.description = message;
			item.tooltip = `${source.label}: ${message}`;
			item.iconPath = icon('failed');
			item.command = { command: 'rscode.mcpServers.openConfiguration', title: 'Open Configuration', arguments: [node] };
			item.contextValue = 'problem';
			return item;
		}
		if (node.type === 'server') {
			const { server } = node;
			const { entry, result } = this.status(server);
			const off = server.effective.every(item => item.disabled);
			const status = result?.status ?? (off ? 'off' : 'none');
			const item = new vscode.TreeItem(server.name, Collapsed);
			item.id = `server:${server.id}`;
			// The flag comes first: a narrow side bar cuts the end.
			item.description = dot([server.different && 'Different settings', server.agents.map(agent => AGENTS[agent]).join(' \u00b7 '), off && !result ? 'disabled' : statusText(result, entry)]);
			item.iconPath = icon(status);
			const tooltip = new vscode.MarkdownString();
			tooltip.appendText(server.names.join(', ') + '\n\n');
			tooltip.appendText(commandLine(entry.config) + '\n\n');
			tooltip.appendText(statusText(result, entry));
			if (result?.at) {
				tooltip.appendText(`, checked ${ago(Date.now() - result.at)}`);
			}
			if (result?.status === 'auth') {
				tooltip.appendText("\n\nSign in from the agent. IsleCode does not read the agents' own tokens.");
			}
			if (server.different) {
				tooltip.appendText('\n\nDifferent settings between agents.');
			}
			item.tooltip = tooltip;
			item.contextValue = [
				'server',
				status === 'checking' ? 'checking' : 'idle',
				server.different && 'different',
				server.entries.some(e => e.canToggle && !e.disabled) && 'canDisable',
				server.entries.some(e => e.canToggle && e.disabled) && 'canEnable',
			]
				.filter(Boolean)
				.join(';');
			return item;
		}
		if (node.type === 'entry') {
			const { entry, server } = node;
			const { source } = entry;
			const own = this.ownResult(node);
			const item = new vscode.TreeItem(AGENTS[source.agent], own?.status === 'ok' ? Collapsed : None);
			item.id = `entry:${server.id}:${source.id}:${entry.name}`;
			item.description = dot([entry.disabled && 'Disabled', SCOPES[source.scope], source.label, entry.name !== server.name && `as ${entry.name}`, own && statusText(own, entry)]);
			item.iconPath = entry.disabled ? icon('off') : own ? icon(own.status) : new vscode.ThemeIcon('go-to-file');
			const tooltip = new vscode.MarkdownString();
			tooltip.appendText(commandLine(entry.config));
			const names = [...Object.keys(entry.config.env), ...Object.keys(entry.config.headers)];
			if (names.length) {
				tooltip.appendText(`\n\nSets ${names.join(', ')}`);
			}
			item.tooltip = tooltip;
			item.command = { command: 'rscode.mcpServers.openConfiguration', title: 'Open Configuration', arguments: [node] };
			item.contextValue = ['entry', entry.canToggle && (entry.disabled ? 'canEnable' : 'canDisable')].filter(Boolean).join(';');
			return item;
		}
		if (node.type === 'tools') {
			const tools = loadedTools(node.entry, node.result.tools);
			const item = new vscode.TreeItem(tools.length === 1 ? '1 Tool' : `${tools.length} Tools`, tools.length ? Expanded : None);
			item.id = `tools:${node.server.id}:${this.state.keyOf(node.entry)}`;
			item.description = `${formatTokens(sum(tools))} tokens`;
			item.tooltip = 'Approximate tokens of the names, descriptions and schemas of the tools: a quarter of their length.';
			item.iconPath = new vscode.ThemeIcon('tools');
			item.contextValue = 'tools';
			return item;
		}
		const { tool } = node;
		const item = new vscode.TreeItem(tool.name, None);
		item.id = `tool:${node.server.id}:${this.state.keyOf(node.entry)}:${node.index}`;
		item.description = dot([formatTokens(tool.tokens), tool.description.split('\n')[0].slice(0, 200)]);
		const tooltip = new vscode.MarkdownString();
		tooltip.appendText(`${tool.name}\n\n${tool.description}`);
		item.tooltip = tooltip;
		item.iconPath = new vscode.ThemeIcon('symbol-method');
		item.contextValue = 'tool';
		return item;
	}
}

module.exports = { ServersProvider, checkTargets, plural };
