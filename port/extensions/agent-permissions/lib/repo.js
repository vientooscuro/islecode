'use strict';
// What committed files can make run on this machine once an agent or an editor opens the folder.
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { readJson, readToml, readText, list, markdown, lineAt, isObject } = require('./files');
const { nodeAt } = require('./jsonc');
const { commands } = require('./claude');
const { PERSONAL_KEYS } = require('./codex');
const git = require('./git');
const { remote } = require('../../agent-workspace/lib/paths');

const MAX_ITEMS = 500;
const EARLY = 'Can run before you trust the folder';
const TRUSTED = 'Codex loads it only for a trusted project';
const MAX_SCRIPT = 1024 * 1024;

const sha = text => crypto.createHash('sha256').update(text).digest('hex').slice(0, 24);
const argv = value => (Array.isArray(value) ? value.map(String).join(' ') : String(value));

/** Files of the folder that `command` names, with their contents' hashes: a pull can change the script and leave the line. */
async function scripts(root, command) {
	const found = [];
	const resolved = command.replace(/\$\{?(CLAUDE_PROJECT_DIR|CURSOR_PROJECT_DIR)\}?|\$\{(workspaceFolder|localWorkspaceFolder)\}/g, root);
	for (const token of resolved.replace(/["']/g, '').split(/[\s;&|()<>]+/).slice(0, 40)) {
		if (!/\/|\.(sh|bash|zsh|js|mjs|cjs|ts|py|rb|pl|ps1|cmd|bat)$/.test(token) || remote(token)) {
			continue;
		}
		try {
			const file = await fs.realpath(path.resolve(root, token));
			const stat = await fs.stat(file);
			if (file.startsWith(root + path.sep) && stat.isFile() && stat.size <= MAX_SCRIPT) {
				found.push({ file, hash: sha(await fs.readFile(file)) });
			}
		} catch {
			// Not a file of this folder.
		}
	}
	return found;
}

async function collect(root, env, errors) {
	const items = [];
	// The home folder is not a repository.
	if (env.home === root) {
		return { items, localTracked: false };
	}
	const ids = new Map();
	const add = async (file, line, name, command, kind, note) => {
		if (items.length >= MAX_ITEMS) {
			return;
		}
		const relative = path.relative(root, file).split(path.sep).join('/');
		const base = `${relative}#${name}`;
		const count = ids.get(base) ?? 0;
		ids.set(base, count + 1);
		const refs = kind === 'settings' ? [] : await scripts(root, command);
		items.push({ note, id: count ? `${base}#${count}` : base, title: name, detail: command, file: relative, path: file, line, kind, scripts: refs.map(ref => path.relative(root, ref.file)),
			hash: sha(JSON.stringify([command, ...refs.map(ref => ref.hash)])) });
	};
	const json = relative => readJson(path.join(root, ...relative.split('/')), errors, undefined, root);
	const line = (file, keys) => {
		const node = nodeAt(file.node, keys);
		return node ? lineAt(file.text, node.s) : 0;
	};

	const tracked = env.trusted ? await git.tracked(root, env.home, ['.claude/settings.local.json']) : [];
	for (const relative of ['.claude/settings.json', ...(tracked.length ? ['.claude/settings.local.json'] : [])]) {
		const file = await json(relative);
		if (!file) {
			continue;
		}
		const data = file.data;
		for (const found of commands(data)) {
			await add(file.file, line(file, found.keys), found.name, found.command, 'command', EARLY);
		}
		for (const [key, name] of [['permissions', 'Claude permission rules'], ['env', 'Claude environment'], ['sandbox', 'Claude sandbox'],
			['enabledPlugins', 'Claude plugins'], ['extraKnownMarketplaces', 'Claude plugin sources'],
			['enableAllProjectMcpServers', 'Approves all MCP servers'], ['enabledMcpjsonServers', 'Approves MCP servers']]) {
			if (data[key] !== undefined && data[key] !== false) {
				await add(file.file, line(file, [key]), name, JSON.stringify(data[key]), 'settings', key === 'env' ? EARLY : undefined);
			}
		}
	}

	for (const [relative, key] of [['.mcp.json', 'mcpServers'], ['.cursor/mcp.json', 'mcpServers'], ['.vscode/mcp.json', 'servers']]) {
		const file = await json(relative);
		for (const [name, server] of Object.entries(isObject(file?.data[key]) ? file.data[key] : {})) {
			const command = [server?.command ?? server?.url ?? '', ...(Array.isArray(server?.args) ? server.args : [])].map(String).join(' ');
			const extras = ['env', 'headers', 'headersHelper'].filter(item => server?.[item] !== undefined).map(item => `${item}: ${JSON.stringify(server[item])}`);
			await add(file.file, line(file, [key, name]), `MCP server ${name}`, [command, ...extras].join('\n'), 'command');
		}
	}

	const cursorHooks = await json('.cursor/hooks.json');
	for (const found of cursorHooks ? commands(cursorHooks.data) : []) {
		await add(cursorHooks.file, line(cursorHooks, found.keys), `Cursor ${found.name}`, found.command, 'command');
	}
	const environment = await json('.cursor/environment.json');
	if (environment) {
		for (const key of ['install', 'start']) {
			if (typeof environment.data[key] === 'string') {
				await add(environment.file, line(environment, [key]), `Cursor agent ${key}`, environment.data[key], 'command');
			}
		}
		for (const [i, terminal] of (Array.isArray(environment.data.terminals) ? environment.data.terminals : []).entries()) {
			if (typeof terminal?.command === 'string') {
				await add(environment.file, line(environment, ['terminals', i]), `Cursor agent terminal ${terminal.name ?? i + 1}`, terminal.command, 'command');
			}
		}
	}

	const tasks = await json('.vscode/tasks.json');
	const all = Array.isArray(tasks?.data.tasks) ? tasks.data.tasks : [];
	const label = task => String(task?.label ?? task?.taskName ?? (task?.script ? `npm: ${task.script}` : 'unnamed'));
	const commandOf = task => {
		const lines = [];
		for (const [where, part] of [['', task], ['macOS: ', task?.osx], ['Linux: ', task?.linux], ['Windows: ', task?.windows]]) {
			const command = part?.command ?? (part?.script ? `npm run ${part.script}` : undefined);
			if (command !== undefined || part?.args) {
				lines.push(where + [command?.value ?? command ?? '', ...(part.args ?? []).map(arg => arg?.value ?? arg)].map(String).join(' '));
			}
		}
		return lines.join('\n') || `a ${task?.type ?? 'custom'} task`;
	};
	const queued = all.map((task, i) => [task, i]).filter(([task]) => task?.runOptions?.runOn === 'folderOpen');
	const seen = new Set(queued.map(([task]) => task));
	// A folder-open task runs the tasks it depends on too.
	for (const [task] of queued) {
		for (const name of [task.dependsOn ?? []].flat()) {
			const i = all.findIndex(other => label(other) === name);
			if (i >= 0 && !seen.has(all[i])) {
				seen.add(all[i]);
				queued.push([all[i], i]);
			}
		}
	}
	for (const [task, i] of queued) {
		await add(tasks.file, line(tasks, ['tasks', i]), `Task ${label(task)} (folder open)`, commandOf(task), 'command');
	}

	const containers = ['.devcontainer/devcontainer.json', '.devcontainer.json',
		...(await list(path.join(root, '.devcontainer'), root)).filter(entry => entry.isDirectory()).slice(0, 20).map(entry => `.devcontainer/${entry.name}/devcontainer.json`)];
	for (const relative of containers) {
		const file = await json(relative);
		for (const key of ['initializeCommand', 'onCreateCommand', 'updateContentCommand', 'postCreateCommand', 'postStartCommand', 'postAttachCommand']) {
			const value = file?.data[key];
			if (value !== undefined) {
				const command = isObject(value) ? Object.values(value).map(argv).join('\n') : argv(value);
				const where = key === 'initializeCommand' ? 'this machine' : 'container';
				await add(file.file, line(file, [key]), `${key} (${where})`, command, 'command');
			}
		}
	}

	const settings = await json('.vscode/settings.json');
	for (const [key, value] of Object.entries(settings?.data ?? {})) {
		if (/^(chat\.tools\..*(autoApprove|AutoApprove)|task\.allowAutomaticTasks|claudeCode\.|claude-code\.|git\.path|terminal\.integrated\.(env|profiles|automationProfile|shellArgs)\b)/.test(key)) {
			await add(settings.file, line(settings, [key]), `Editor setting ${key}`, JSON.stringify(value), 'settings');
		}
	}

	for (const [dir, kind] of [['.claude/commands', 'command'], ['.claude/skills', 'skill'], ['.claude/agents', 'agent']]) {
		for (const file of await markdown(path.join(root, ...dir.split('/')), root)) {
			const text = await readText(file, 256 * 1024, root).catch(() => undefined);
			if (text === undefined) {
				continue;
			}
			const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
			const granted = header.split('\n').filter(entry => /^(allowed-tools|permissionMode|hooks|\s+(command|-\s*(Bash|Edit|Write)))\b|^tools:.*Bash/.test(entry));
			// !`command` runs while the command or skill is expanded, before the model sees it.
			const inline = kind === 'agent' ? [] : [...text.matchAll(/!`([^`\n]+)`/g)].map(match => match[1]);
			if (granted.length || inline.length) {
				const name = path.basename(file) === 'SKILL.md' ? path.basename(path.dirname(file)) : path.basename(file, '.md');
				await add(file, 0, `${kind === 'command' ? `Command /${name}` : `${kind === 'skill' ? 'Skill' : 'Agent'} ${name}`}`, [...inline, ...granted].join('\n'), 'command');
			}
		}
	}

	const codex = path.join(root, '.codex', 'config.toml');
	const config = await readToml(codex, errors, root);
	for (const key of ['approval_policy', 'sandbox_mode', 'sandbox_workspace_write', 'hooks', ...PERSONAL_KEYS]) {
		if (config?.data[key] !== undefined) {
			const inert = PERSONAL_KEYS.includes(key);
			await add(codex, 0, `Codex ${key}${inert ? ' (no effect)' : ''}`, JSON.stringify(config.data[key]), key === 'hooks' ? 'command' : 'settings',
				inert ? 'A project file cannot set this: Codex ignores it' : TRUSTED);
		}
	}
	for (const [name, server] of Object.entries(isObject(config?.data.mcp_servers) ? config.data.mcp_servers : {})) {
		const command = [server?.command ?? server?.url ?? '', ...(Array.isArray(server?.args) ? server.args : [])].map(String).join(' ');
		await add(codex, 0, `Codex MCP server ${name}`, server?.env ? `${command}\nenv: ${JSON.stringify(server.env)}` : command, 'command', TRUSTED);
	}
	const hooks = await json('.codex/hooks.json');
	for (const found of hooks ? commands(hooks.data) : []) {
		await add(hooks.file, line(hooks, found.keys), `Codex ${found.name}`, found.command, 'command', TRUSTED);
	}
	for (const entry of (await list(path.join(root, '.codex', 'rules'), root)).filter(item => item.name.endsWith('.rules')).slice(0, 20)) {
		const file = path.join(root, '.codex', 'rules', entry.name);
		const text = await readText(file, undefined, root).catch(() => undefined);
		if (text !== undefined) {
			await add(file, 0, `Codex rules ${entry.name}`, text.slice(0, 4000) + (text.length > 4000 ? `\n… ${sha(text)}` : ''), 'settings', TRUSTED);
		}
	}

	if (env.trusted) {
		const configured = await git.hooksPath(root, env.home);
		if (configured) {
			let dir = path.resolve(root, configured.replace(/^~(?=\/)/, env.home));
			// Husky points git at a generated folder whose scripts call the committed ones beside it.
			if (path.basename(dir) === '_' && path.basename(path.dirname(dir)) === '.husky') {
				dir = path.dirname(dir);
			}
			const relative = path.relative(root, dir);
			if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
				for (const name of (await git.tracked(root, env.home, [relative])).slice(0, 50)) {
					const file = path.join(root, name);
					const text = await readText(file, MAX_SCRIPT, root).catch(() => undefined);
					if (text !== undefined) {
						await add(file, 0, `Git hook ${path.basename(name)}`, text, 'hook');
					}
				}
			}
		}
	}
	return { items, localTracked: tracked.length > 0 };
}

module.exports = { collect };
