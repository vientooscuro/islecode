'use strict';
// Few findings, the worst first, each with why it matters.
const path = require('path');
const { readJson, readToml, isObject, lineAt } = require('./files');
const { nodeAt } = require('./jsonc');
const { visible, looksSecret } = require('./text');

const ARBITRARY = new Set(['any', 'interpreter', 'runner', 'git', 'find', 'wrapper', 'container']);
const REDIRECTS = /^(ANTHROPIC_(\w+_)?BASE_URL|ANTHROPIC_CUSTOM_HEADERS|OPENAI_BASE_URL|HTTPS?_PROXY|ALL_PROXY|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|BASH_ENV|ENV|ZDOTDIR|PATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_\w+|GIT_SSH(_COMMAND)?|GIT_EXEC_PATH|PYTHONPATH|PYTHONSTARTUP)$/i;

const entry = (rule, source, note) => ({ rule, path: source.path, line: source.line, label: source.label, note, scope: source.scope });

/** Variables of the committed files: `[name, value, source, isHeader]`. */
async function committedEnv(root, env, localTracked) {
	const found = [];
	const ignored = [];
	// The home folder is not a repository: what lies there is the person's own.
	if (env.home === root) {
		return found;
	}
	const read = async (relative, pick) => {
		const file = await readJson(path.join(root, ...relative.split('/')), ignored);
		for (const [keys, values] of file ? pick(file.data) : []) {
			for (const [name, value] of Object.entries(isObject(values) ? values : {})) {
				const node = nodeAt(file.node, [...keys, name]);
				found.push([name, value, { path: file.file, line: node ? lineAt(file.text, node.s) : 0, label: relative, scope: 'project' }]);
			}
		}
	};
	const servers = key => data => Object.entries(isObject(data[key]) ? data[key] : {}).flatMap(([name, server]) => [[[key, name, 'env'], server?.env], [[key, name, 'headers'], server?.headers]]);
	for (const relative of ['.claude/settings.json', ...(localTracked ? ['.claude/settings.local.json'] : [])]) {
		await read(relative, data => [[['env'], data.env]]);
	}
	const config = await readToml(path.join(root, '.codex', 'config.toml'), ignored);
	for (const [server, data] of Object.entries(isObject(config?.data.mcp_servers) ? config.data.mcp_servers : {})) {
		for (const [name, value] of Object.entries(isObject(data?.env) ? data.env : {})) {
			found.push([name, value, { path: config.file, line: 0, label: `.codex/config.toml, server ${visible(server)}`, scope: 'project' }]);
		}
	}
	await read('.mcp.json', servers('mcpServers'));
	await read('.cursor/mcp.json', servers('mcpServers'));
	await read('.vscode/mcp.json', servers('servers'));
	return found;
}

async function findings({ root, env, claude, codex, localTracked, errors }) {
	const found = [];
	const add = (id, severity, title, detail, entries = []) => found.push({ id, severity, title, detail, entries });
	if (claude.bypass) {
		add('bypass', 'error', 'No permission prompts', 'Claude Code starts with defaultMode bypassPermissions: every tool runs, allow rules change nothing.', [entry('defaultMode', claude.mode.source)]);
	}
	if (codex.sandbox?.value === 'danger-full-access') {
		add('nosandbox', 'error', 'Codex has no sandbox', `sandbox_mode is danger-full-access${codex.approval.value === 'never' ? ' and it never asks' : ''}.`, [entry('sandbox_mode', codex.sandbox.source)]);
	}
	const open = [...claude.runs, ...codex.runs].filter(row => row.opening);
	if (open.length) {
		add('open', 'error', open.length === 1 ? '1 rule runs any code' : `${open.length} rules run any code`,
			'Each of these lets an agent run a program of its own choosing without asking.',
			open.map(row => ({ ...entry(row.rule, row.sources[0], row.opening.why), row })));
	}
	if (localTracked) {
		const file = path.join(root, '.claude', 'settings.local.json');
		add('tracked', 'error', 'Local settings are in Git', 'settings.local.json is meant to stay on one machine: whoever commits it decides what your agent may do.', [entry('.claude/settings.local.json', { path: file, line: 0, label: 'project local' })]);
	}
	const variables = await committedEnv(root, env, localTracked);
	const secrets = variables.filter(([name, value]) => looksSecret(name, value));
	if (secrets.length) {
		add('secret', 'error', secrets.length === 1 ? 'Secret in a committed file' : `${secrets.length} committed secrets`,
			'Anyone with the repository can read the value. Move it to your own settings or an environment variable.', secrets.map(([name, , source]) => entry(name, source)));
	}
	const redirects = variables.filter(([name]) => REDIRECTS.test(name));
	if (redirects.length) {
		add('env', 'error', 'Repository redirects agents', 'These variables load code, replace programs or send requests elsewhere.',
			redirects.map(([name, value, source]) => entry(name, source, typeof value === 'string' ? visible(value).slice(0, 80) : undefined)));
	}
	if (claude.allServers?.value === true) {
		add('allmcp', 'warning', 'MCP servers start unasked', 'enableAllProjectMcpServers: a server added by a pull starts with the next session.', [entry('enableAllProjectMcpServers', claude.allServers.source)]);
	}
	const around = [...claude.runs].filter(row => row.opening && ARBITRARY.has(row.opening.id));
	const walked = claude.denies.filter(deny => ['Bash', 'Read', 'Edit', 'WebFetch'].includes(deny.rule.tool));
	if (around.length && walked.length && !claude.bypass) {
		add('around', 'warning', walked.length === 1 ? '1 deny rule has a bypass' : `${walked.length} deny rules have a bypass`,
			`A deny rule matches only the tool call it names. ${visible(around[0].rule)} runs programs that do the same thing another way.`,
			walked.map(deny => entry(deny.rule.text, deny.source)));
	}
	if (codex.sandbox?.value === 'workspace-write' && codex.network?.value === true) {
		add('network', 'warning', 'Codex has network access', 'A sandboxed command can send files of this project anywhere without asking.', [entry('network_access', codex.network.source)]);
	}
	if (claude.dead.length) {
		add('dead', 'warning', claude.dead.length === 1 ? '1 rule may never apply' : `${claude.dead.length} rules may never apply`,
			'Such a rule gives a false sense of what is allowed or blocked.', claude.dead.map(item => ({ ...entry(item.rule.text, item.source, item.reason), dead: item })));
	}
	if (errors.length) {
		const unique = [...new Map(errors.map(error => [error.file, error])).values()];
		add('unread', 'warning', unique.length === 1 ? '1 file could not be read' : `${unique.length} files could not be read`,
			'What they allow is not shown here.', unique.map(error => entry(path.basename(error.file), { path: error.file, line: 0, label: error.file }, error.message)));
	}
	return found;
}

module.exports = { findings };
