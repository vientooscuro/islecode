'use strict';
// Few findings, the worst first, each with why it matters.
const path = require('path');
const { inside, readJson, readToml, isObject, lineAt } = require('./files');
const { nodeAt } = require('./jsonc');
const { visible, looksSecret } = require('./text');

const ARBITRARY = new Set(['any', 'interpreter', 'runner', 'git', 'find', 'wrapper', 'container']);
const REDIRECTS = /^(ANTHROPIC_(\w+_)?BASE_URL|ANTHROPIC_CUSTOM_HEADERS|OPENAI_BASE_URL|HTTPS?_PROXY|ALL_PROXY|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|BASH_ENV|ENV|ZDOTDIR|PATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_\w+|GIT_SSH(_COMMAND)?|GIT_EXEC_PATH|PYTHONPATH|PYTHONSTARTUP)$/i;

// What holds in every project, as opposed to what this folder or its entry in ~/.claude.json brings.
const USER = new Set(['user', 'managed', 'default']);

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
		const file = await readJson(path.join(root, ...relative.split('/')), ignored, undefined, root);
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
	const config = await readToml(path.join(root, '.codex', 'config.toml'), ignored, root);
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

/** `title` takes the number of entries: what the person's own settings cause is a finding of its own. */
async function findings({ root, env, claude, codex, localTracked, errors }) {
	const found = [];
	const add = (id, severity, title, detail, entries) => {
		for (const level of ['project', 'user']) {
			const part = entries.filter(item => USER.has(item.scope) === (level === 'user'));
			if (part.length) {
				found.push({ id, level, severity, title: `${title(part.length, part)}${level === 'user' ? ' in your settings' : ''}`, detail, entries: part });
			}
		}
	};
	const fixed = text => () => text;
	const counted = (one, many) => n => (n === 1 ? one : `${n} ${many}`);
	if (claude.bypass) {
		add('bypass', 'error', fixed('No permission prompts'), 'Claude Code starts with defaultMode bypassPermissions: every tool runs, allow rules change nothing.', [entry('defaultMode', claude.mode.source)]);
	}
	if (codex.sandbox?.value === 'danger-full-access') {
		add('nosandbox', 'error', fixed('Codex has no sandbox'), `sandbox_mode is danger-full-access${codex.approval.value === 'never' ? ' and it never asks' : ''}.`, [entry('sandbox_mode', codex.sandbox.source)]);
	}
	const open = [...claude.runs, ...codex.runs].filter(row => row.opening);
	add('open', 'error', n => (n === 1 ? '1 rule runs any code' : `${n} rules run any code`), 'Each of these lets an agent run a program of its own choosing without asking.',
		open.map(row => ({ ...entry(row.rule, row.sources[0], row.opening.why), row })));
	if (localTracked) {
		const file = path.join(root, '.claude', 'settings.local.json');
		add('tracked', 'error', fixed('Local settings are in Git'), 'settings.local.json is meant to stay on one machine: whoever commits it decides what your agent may do.', [entry('.claude/settings.local.json', { path: file, line: 0, label: 'project local', scope: 'local' })]);
	}
	const variables = await committedEnv(root, env, localTracked);
	add('secret', 'error', counted('Secret in a committed file', 'committed secrets'), 'Anyone with the repository can read the value. Move it to your own settings or an environment variable.',
		variables.filter(([name, value]) => looksSecret(name, value)).map(([name, , source]) => entry(name, source)));
	add('env', 'error', fixed('Repository redirects agents'), 'These variables load code, replace programs or send requests elsewhere. Claude Code can apply them before you trust the folder.',
		variables.filter(([name]) => REDIRECTS.test(name)).map(([name, value, source]) => entry(name, source, typeof value === 'string' ? visible(value).slice(0, 80) : undefined)));
	if (claude.allServers?.value === true) {
		add('allmcp', 'warning', fixed('MCP servers start unasked'), 'enableAllProjectMcpServers: a server added by a pull starts with the next session.', [entry('enableAllProjectMcpServers', claude.allServers.source)]);
	}
	const around = claude.runs.filter(row => row.opening && ARBITRARY.has(row.opening.id));
	if (around.length && !claude.bypass) {
		// The user's own only when both the deny rule and the rule around it are.
		const own = around.find(row => row.sources.every(source => USER.has(source.scope)));
		const walked = claude.denies.filter(deny => ['Bash', 'Read', 'Edit', 'WebFetch'].includes(deny.rule.tool));
		add('around', 'warning', n => (n === 1 ? '1 deny rule has a bypass' : `${n} deny rules have a bypass`),
			`A Read deny also covers cat, head, tail and sed, but not grep -r or a script; other deny rules match only what they name. ${visible((own ?? around[0]).rule)} runs programs that do the same thing another way.`,
			walked.map(deny => ({ ...entry(deny.rule.text, deny.source), scope: own ? deny.source.scope : 'project' })));
	}
	if (codex.sandbox?.value === 'workspace-write' && codex.network?.value === true) {
		add('network', 'warning', fixed('Codex has network access'), 'A sandboxed command can send files of this project anywhere without asking.', [entry('network_access', codex.network.source)]);
	}
	add('path', 'warning', counted('1 rule is not an absolute path', 'rules are not absolute paths'), 'A single / starts at the folder of the settings: the project, or ~/.claude in user settings. An absolute path starts with //.',
		claude.paths.map(item => entry(item.rule.text, item.source)));
	const never = (n, part) => `${part.every(item => item.dead.sure) ? (n === 1 ? 'never applies' : 'never apply') : `may never apply`}`;
	add('dead', 'warning', (n, part) => `${n} ${n === 1 ? 'rule' : 'rules'} ${never(n, part)}`, 'Such a rule gives a false sense of what is allowed or blocked.',
		claude.dead.map(item => ({ ...entry(item.rule.text, item.source, item.reason), dead: item, scope: item.by && !USER.has(item.by) ? item.by : item.source.scope })));
	add('inert', 'warning', counted('1 Codex setting has no effect', 'Codex settings have no effect'), 'They look active and Codex does not use them.',
		codex.inert.map(item => entry(item.name, item.source, item.note)));
	const unread = [...new Map(errors.map(error => [error.file, error])).values()];
	add('unread', 'warning', counted('1 file could not be read', 'files could not be read'), 'What they allow is not shown here.',
		unread.map(error => entry(path.basename(error.file), { path: error.file, line: 0, label: error.file, scope: inside(root, error.file) && root !== env.home ? 'project' : 'user' }, error.message)));
	return found;
}

module.exports = { findings };
