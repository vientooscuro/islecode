'use strict';
// MCP Servers: the servers every coding agent is configured with, as one list, with what each loads into a request.
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const formats = require('./lib/formats');
const jsonc = require('./lib/jsonc');
const git = require('../agent-workspace/lib/git');
const model = require('./lib/model');
const { check } = require('./lib/check');
const { launcher } = require('./lib/launcher');
const { writeFile } = require('./lib/write');
const { consent, escape, fitsModal, wrapped } = require('./lib/consent');
const { ServersProvider, checkTargets, plural } = require('./lib/view');
const { guarded } = require('../agent-workspace/lib/notify');

const VIEW = 'rscode.mcpServers.view';
const CMD = name => `rscode.mcpServers.${name}`;
const PREVIEW = 'rscode-mcp-preview';
const { AGENTS, SCOPES } = formats;
const KEPT_TOOLS = 500;
/** The name of IsleCode's own server in the agents' files. */
const BRIDGE = 'islecode';

const running = new Map();

/** `user` stands in for the person's home folder and environment in tests: Bun's homedir() ignores a changed HOME. */
exports.activate = (context, user = { home: os.homedir(), env: process.env }) => {
	const say = guarded(vscode.window);
	const { home, env } = user;
	const root = () => {
		const folder = vscode.workspace.workspaceFolders?.[0];
		return folder?.uri.scheme === 'file' ? folder.uri.fsPath : undefined;
	};
	const state = {
		servers: [],
		problems: [],
		sources: [],
		results: new Map(Object.entries(context.workspaceState.get('results') ?? {})),
		keyOf: model.checkKey,
		resultOf: entry => (running.has(model.checkKey(entry)) ? { status: 'checking' } : state.results.get(model.checkKey(entry))),
	};
	const provider = new ServersProvider(state);
	const treeView = vscode.window.createTreeView(VIEW, { treeDataProvider: provider, showCollapseAll: true });
	const previews = new Map();

	function update() {
		provider.refresh();
		const totals = model.agentTotals(state.servers, entry => state.results.get(model.checkKey(entry)));
		const known = totals.filter(total => total.known);
		const description = known.map(total => `${AGENTS[total.agent]} ${model.formatTokens(total.tokens)}${total.unknown ? '+' : ''}`).join(' \u00b7 ');
		treeView.description = description;
		// The header of a narrow side bar cuts its description off.
		treeView.message = known.length ? `Tool tokens: ${description}${known.some(total => total.unknown) ? ' (+ more unchecked)' : ''}` : undefined;
		const broken = state.servers.filter(server => ['auth', 'failed'].includes(provider.status(server).result?.status)).length;
		treeView.badge = broken ? { value: broken, tooltip: `${plural(broken, 'MCP server')} to look at` } : undefined;
	}

	let loading;
	let again = false;
	/** One load at a time; a change during it loads once more. */
	function reload() {
		if (loading) {
			again = true;
			return loading;
		}
		loading = (async () => {
			do {
				again = false;
				const loaded = await formats.load({ root: root(), home, env });
				state.sources = loaded.sources;
				state.problems = loaded.problems;
				state.servers = model.merge(loaded.entries);
			} while (again);
			update();
		})().finally(() => (loading = undefined));
		return loading;
	}

	// Files are watched only while the view shows.
	let watchers = [];
	let timer;
	function unwatch() {
		watchers.forEach(watcher => watcher.close());
		watchers = [];
		clearTimeout(timer);
		timer = undefined;
	}
	function watch() {
		unwatch();
		const wanted = new Map();
		const files = [...formats.sources({ root: root(), home, env }).map(source => source.file), path.join(home, '.claude', 'settings.json')];
		if (root()) {
			files.push(path.join(root(), '.claude', 'settings.json'), path.join(root(), '.claude', 'settings.local.json'));
		}
		for (const file of files) {
			// A folder that is not there yet shows up as an entry of its parent.
			let entry = file;
			while (!fs.existsSync(path.dirname(entry)) && entry !== path.dirname(entry)) {
				entry = path.dirname(entry);
			}
			const folder = path.dirname(entry);
			wanted.set(folder, (wanted.get(folder) ?? new Set()).add(path.basename(entry)));
		}
		for (const [folder, names] of wanted) {
			try {
				const watcher = fs.watch(folder, (event, name) => {
					if (name && names.has(String(name))) {
						timer ??= setTimeout(() => {
							timer = undefined;
							watch();
							void reload();
						}, 500);
					}
				});
				watcher.on('error', () => {});
				watchers.push(watcher);
			} catch {
				// Refresh stays.
			}
		}
	}
	function visibility() {
		if (treeView.visible) {
			watch();
			void reload();
		} else {
			unwatch();
		}
	}

	function save() {
		const entries = state.servers.flatMap(server => server.entries);
		const current = new Set(entries.map(model.checkKey));
		for (const key of state.results.keys()) {
			if (!current.has(key)) {
				state.results.delete(key);
			}
		}
		return context.workspaceState.update('results', Object.fromEntries(state.results));
	}

	const serverOf = async node => {
		await (loading ?? (state.sources.length ? undefined : reload()));
		if (node?.server) {
			return state.servers.find(server => server.id === node.server.id);
		}
		const items = state.servers.map(server => ({ label: server.name, description: server.agents.map(agent => AGENTS[agent]).join(' \u00b7 '), server }));
		return (await vscode.window.showQuickPick(items, { placeHolder: 'MCP server' }))?.server;
	};

	/** The entry a row stands for; a server's row asks which of those that pass `filter`. */
	async function entryOf(node, filter, placeHolder) {
		const server = await serverOf(node);
		if (!server) {
			return undefined;
		}
		const wanted = node?.entry && node.type === 'entry' ? server.entries.filter(entry => entry.source.id === node.entry.source.id && entry.name === node.entry.name) : server.entries;
		const entries = wanted.filter(filter);
		if (entries.length < 2) {
			return entries[0] && { server, entry: entries[0] };
		}
		const items = entries.map(entry => ({ label: AGENTS[entry.source.agent], description: `${SCOPES[entry.source.scope]} \u00b7 ${entry.source.label}`, entry }));
		const picked = await vscode.window.showQuickPick(items, { placeHolder });
		return picked && { server, entry: picked.entry };
	}

	/** A native modal when everything fits in it, else the whole text in an editor with the buttons beside it. */
	async function confirm(question, detail, action) {
		if (fitsModal(detail)) {
			return say.showWarningMessage(question, { modal: true, detail }, action);
		}
		await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(previewUri('commands-to-check.txt', `${wrapped(detail)}\n`)), { preview: true });
		return say.showWarningMessage(`${question} Read the commands in the editor first.`, action, 'Cancel');
	}

	async function allowed(entries) {
		const approved = new Set(context.workspaceState.get('approved') ?? []);
		const ask = new Map();
		for (const entry of entries) {
			if (entry.config.transport !== 'stdio' && entry.source.scope !== 'project') {
				continue;
			}
			const { text, host } = consent(entry, { env, root: root() });
			const key = model.approvalKey(entry, { root: root(), host });
			if (!approved.has(key)) {
				ask.set(key, { entry, text });
			}
		}
		if (!ask.size) {
			return true;
		}
		const list = [...ask.values()];
		const runs = list.some(({ entry }) => entry.config.transport === 'stdio');
		const question = list.length === 1 ? `${runs ? 'Run' : 'Connect to'} "${escape(list[0].entry.name)}" to check it?` : `Check these ${list.length} server configurations?`;
		const action = runs ? 'Run and Check' : 'Connect';
		const detail = `${list.map(item => item.text).join('\n\n')}\n\nAllowed once for this workspace, until the command or its settings change.`;
		if ((await confirm(question, detail, action)) !== action) {
			return false;
		}
		ask.forEach((item, key) => approved.add(key));
		await context.workspaceState.update('approved', [...approved].slice(-500));
		return true;
	}

	async function run(entries) {
		if (!vscode.workspace.isTrusted) {
			await vscode.window.showWarningMessage('Trust this workspace to check MCP servers.');
			return;
		}
		const unique = new Map(entries.map(entry => [model.checkKey(entry), entry]));
		for (const key of running.keys()) {
			unique.delete(key);
		}
		if (!unique.size || !(await allowed([...unique.values()]))) {
			return;
		}
		const seconds = vscode.workspace.getConfiguration('rscode.mcpServers').get('timeout');
		const timeout = Math.min(600, Math.max(5, Number(seconds) || 30)) * 1000;
		const queue = [...unique];
		for (const [key] of queue) {
			running.set(key, { controller: new AbortController() });
		}
		update();
		const worker = async () => {
			for (let next; (next = queue.shift()); ) {
				const [key, entry] = next;
				const job = running.get(key);
				job.done = check(entry, { env, root: root(), timeout, signal: job.controller.signal });
				const result = await job.done;
				running.delete(key);
				if (result.status !== 'cancelled') {
					state.results.set(key, { ...result, tools: result.tools?.slice(0, KEPT_TOOLS), at: Date.now() });
				}
				update();
			}
		};
		await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
		await save();
	}

	const fail = (what, error) => say.showErrorMessage(`${what}: ${error.message}.`);

	/** Reads `source` afresh, applies `change` to its text and writes it back. */
	async function rewrite(source, file, change) {
		const text = await formats.readText(file, source.scope === 'project' ? source.root : undefined);
		const next = change(text ?? '');
		if (next !== (text ?? '')) {
			await writeFile(file, next, { expected: text, root: source.scope === 'project' ? source.root : undefined });
		}
	}

	async function toggle(node, enabled) {
		const found = await entryOf(node, entry => entry.canToggle && entry.disabled === enabled, `${enabled ? 'Enable' : 'Disable'} for which agent?`);
		if (!found) {
			return;
		}
		const { entry } = found;
		const { source, name } = entry;
		try {
			if (source.agent === 'codex') {
				await rewrite(source, source.file, text => formats.edit(source, text, name, { enabled }));
			} else {
				// Claude Code's own switch for a .mcp.json server: a list in the person's settings of this project.
				const list = text => jsonc.toggleItem(text, ['disabledMcpjsonServers'], name, !enabled);
				if (!enabled || entry.disabledBy.includes('local')) {
					await rewrite(source, path.join(source.root, '.claude', 'settings.local.json'), list);
				}
				if (enabled && entry.disabledBy.includes('state')) {
					const claude = state.sources.find(item => item.id === 'claude.local');
					await rewrite(claude, claude.file, text => jsonc.toggleItem(text, ['projects', claude.keyPath[1], 'disabledMcpjsonServers'], name, false));
				}
			}
		} catch (error) {
			await fail(`Cannot change ${source.label}`, error);
		}
		await reload();
	}

	async function remove(node) {
		const found = await entryOf(node, () => true, 'Remove from which agent?');
		if (!found) {
			return;
		}
		const { source, name } = found.entry;
		const action = 'Remove';
		const detail = `Deletes its entry from ${source.label}, with its settings and any secrets written there. This cannot be undone.`;
		if ((await say.showWarningMessage(`Remove "${name}" from ${AGENTS[source.agent]}?`, { modal: true, detail }, action)) !== action) {
			return;
		}
		try {
			await rewrite(source, source.file, text => formats.edit(source, text, name, { remove: true }));
		} catch (error) {
			await fail(`Cannot change ${source.label}`, error);
		}
		await reload();
	}

	/** Whether Git leaves the file out of commits. */
	const ignored = (folder, file) =>
		git.run(folder, ['check-ignore', '-q', '--', file], { timeout: 10_000 }).then(({ code }) => code === 0, () => false);

	const previewUri = (name, text) => {
		const uri = vscode.Uri.from({ scheme: PREVIEW, path: `/${previews.size}/${name}` });
		previews.set(uri.toString(), text);
		return uri;
	};

	/** Writes `config` as the entry `name` of `target`, after the person saw the difference. Whether it was written. */
	async function writeEntry(target, name, config, note = '') {
		const existing = state.servers.flatMap(server => server.entries).find(entry => entry.source.id === target.id && entry.name === name);
		const data = formats.toTarget(config, target);
		const kept = Object.fromEntries(Object.entries(existing?.raw ?? {}).filter(([key]) => !formats.CONNECTION_KEYS.includes(key)));
		const next = { ...kept, ...data };
		// The file is read now, so that one that cannot be edited is refused before anything is asked.
		const current = (await formats.readText(target.file, target.scope === 'project' ? target.root : undefined)) ?? '';
		formats.edit(target, current, name, { set: next });
		const extension = target.kind === 'toml' ? 'toml' : 'json';
		const title = `${name} in ${target.label}`;
		await vscode.commands.executeCommand('vscode.diff', previewUri(`before.${extension}`, formats.preview(target, name, existing?.raw)), previewUri(`after.${extension}`, formats.preview(target, name, next)), title, { preview: true });
		const write = 'Write';
		if ((await say.showInformationMessage(`Write ${name} to ${target.label}?${note}`, write, 'Cancel')) !== write) {
			return false;
		}
		await rewrite(target, target.file, text => formats.edit(target, text, name, { set: next }));
		return true;
	}

	/** Lets an agent in a terminal use this IsleCode: its configuration gets the bridge, and the setting goes on. */
	async function connect() {
		await (loading ?? reload());
		let target;
		try {
			const start = launcher({ appRoot: vscode.env.appRoot, storage: context.globalStorageUri?.fsPath, home });
			// A file of the project is the last choice: a commit would publish a path of this computer.
			const order = ['local', 'user', 'project'];
			const items = state.sources
				.filter(source => source.agent !== 'vscode')
				.sort((a, b) => order.indexOf(a.scope) - order.indexOf(b.scope))
				.map(source => ({
					label: AGENTS[source.agent],
					description: `${SCOPES[source.scope]} \u00b7 ${source.label}`,
					detail: { local: 'This project, for you alone', user: 'Every project, for you alone', project: 'Can be committed, with a path of this computer in it' }[source.scope],
					source,
				}));
			target = (await vscode.window.showQuickPick(items, { placeHolder: 'Connect IsleCode to which agent?', matchOnDescription: true }))?.source;
			if (!target || !(await writeEntry(target, BRIDGE, { transport: 'stdio', headers: {}, refs: new Set(), ...start }))) {
				return;
			}
		} catch (error) {
			await fail(target ? `Cannot connect ${AGENTS[target.agent]}` : 'Cannot connect IsleCode', error);
			return;
		}
		await reload();
		const settings = vscode.workspace.getConfiguration('rscode.agents');
		if (settings.get('mcpServer.enabled') === true) {
			await say.showInformationMessage(`${AGENTS[target.agent]} knows IsleCode now. Restart it if it runs already.`);
			return;
		}
		const turnOn = 'Turn On';
		const detail = 'Agents reach IsleCode only while its MCP server is on. The first time one asks for a project, you decide in the window of that project what it may read.';
		if ((await say.showInformationMessage('Turn on the MCP server of IsleCode?', { modal: true, detail }, turnOn)) === turnOn) {
			await settings.update('mcpServer.enabled', true, vscode.ConfigurationTarget.Global);
		}
	}

	async function copy(node) {
		const server = await serverOf(node);
		if (!server) {
			return;
		}
		let entry = node?.type === 'entry' ? server.entries.find(e => e.source.id === node.entry.source.id && e.name === node.entry.name) : server.effective[0];
		if (node?.type !== 'entry' && server.different) {
			entry = (await entryOf({ server }, () => true, "Copy whose settings?"))?.entry;
		}
		if (!entry) {
			return;
		}
		const items = state.sources
			.filter(source => source.id !== entry.source.id)
			.map(source => ({
				label: AGENTS[source.agent],
				description: `${SCOPES[source.scope]} \u00b7 ${source.label}`,
				detail: server.entries.some(e => e.source.id === source.id) ? 'Replaces its entry' : undefined,
				source,
			}));
		const target = (await vscode.window.showQuickPick(items, { placeHolder: `Copy ${entry.name} to`, matchOnDescription: true }))?.source;
		if (!target) {
			return;
		}
		const existing = server.entries.find(e => e.source.id === target.id);
		const name = existing?.name ?? entry.name;
		try {
			if (!/^[A-Za-z0-9_-]+$/.test(name) && (target.agent === 'codex' || target.agent === 'claude')) {
				throw new Error(`${AGENTS[target.agent]} allows only letters, digits, - and _ in a server's name`);
			}
			let { config } = entry;
			const safe = formats.referenced(config, name);
			let variables = [];
			if (safe.names.length && target.scope === 'project' && !(await ignored(target.root, target.file))) {
				const useReferences = 'Use Environment References';
				const useSecrets = 'Copy the Secrets';
				const detail = `Git does not ignore ${target.label}, so a commit would publish the secrets written in this entry. With environment references the file names ${safe.names.join(', ')}, and you set those variables where the agent starts.`;
				const answer = await say.showWarningMessage(`${target.label} can be committed`, { modal: true, detail }, useReferences, useSecrets);
				if (!answer) {
					return;
				}
				if (answer === useReferences) {
					({ config } = safe);
					variables = safe.names;
				}
			}
			await writeEntry(target, name, config, variables.length ? ` Set ${variables.join(', ')} for ${AGENTS[target.agent]}.` : '');
		} catch (error) {
			await fail(`Cannot copy to ${target.label}`, error);
		}
		await reload();
	}

	async function compare(node) {
		const server = await serverOf(node);
		if (!server) {
			return;
		}
		const [first, ...rest] = server.effective;
		const others = rest.filter(entry => model.approvalKey(entry) !== model.approvalKey(first));
		if (!others.length) {
			await say.showInformationMessage(`${server.name} has the same settings in every agent.`);
			return;
		}
		let other = others[0];
		if (others.length > 1) {
			const items = others.map(entry => ({ label: AGENTS[entry.source.agent], description: entry.source.label, entry }));
			other = (await vscode.window.showQuickPick(items, { placeHolder: `Compare ${AGENTS[first.source.agent]} with` }))?.entry;
			if (!other) {
				return;
			}
		}
		const [left, right] = model.compareText(first, other);
		const title = `${server.name}: ${AGENTS[first.source.agent]} \u2194 ${AGENTS[other.source.agent]}`;
		await vscode.commands.executeCommand('vscode.diff', previewUri(`${first.source.agent}.json`, left), previewUri(`${other.source.agent}.json`, right), title, { preview: true });
	}

	async function openConfiguration(node) {
		let source = node?.problem?.source;
		let name;
		if (!source) {
			const found = await entryOf(node, () => true, 'Open which configuration?');
			if (!found) {
				return;
			}
			({ source, name } = found.entry);
		}
		const document = await vscode.workspace.openTextDocument(vscode.Uri.file(source.file));
		const at = document.positionAt(name === undefined ? 0 : formats.locate(source, document.getText(), name));
		await vscode.window.showTextDocument(document, { selection: new vscode.Range(at, at), preview: true });
	}

	context.subscriptions.push(
		treeView,
		{ dispose: unwatch },
		{ dispose: () => running.forEach(job => job.controller.abort()) },
		treeView.onDidChangeVisibility(visibility),
		vscode.workspace.onDidChangeWorkspaceFolders(() => treeView.visible && visibility()),
		vscode.workspace.registerTextDocumentContentProvider(PREVIEW, { provideTextDocumentContent: uri => previews.get(uri.toString()) ?? '' }),
		vscode.commands.registerCommand(CMD('refresh'), reload),
		vscode.commands.registerCommand(CMD('check'), async node => {
			const server = await serverOf(node);
			if (server) {
				await run(node?.type === 'entry' ? server.entries.filter(e => e.source.id === node.entry.source.id && e.name === node.entry.name) : checkTargets(server, model.checkKey));
			}
		}),
		vscode.commands.registerCommand(CMD('checkAll'), async () => {
			await reload();
			const enabled = state.servers.filter(server => server.effective.some(entry => !entry.disabled));
			await run(enabled.flatMap(server => checkTargets(server, model.checkKey)));
		}),
		vscode.commands.registerCommand(CMD('stop'), async node => {
			const server = await serverOf(node);
			server?.entries.forEach(entry => running.get(model.checkKey(entry))?.controller.abort());
		}),
		vscode.commands.registerCommand(CMD('openConfiguration'), openConfiguration),
		vscode.commands.registerCommand(CMD('copy'), copy),
		vscode.commands.registerCommand(CMD('connect'), connect),
		vscode.commands.registerCommand(CMD('disable'), node => toggle(node, false)),
		vscode.commands.registerCommand(CMD('enable'), node => toggle(node, true)),
		vscode.commands.registerCommand(CMD('remove'), remove),
		vscode.commands.registerCommand(CMD('compare'), compare),
	);
	visibility();
};

exports.deactivate = async () => {
	const jobs = [...running.values()];
	jobs.forEach(job => job.controller.abort());
	await Promise.all(jobs.map(job => job.done));
};
