'use strict';
// Running Services: the listening processes of development in the Agent Workspace, and a safe way to stop them.
const vscode = require('vscode');
const os = require('os');
const { createSystem, run } = require('./lib/system');
const { Scanner } = require('./lib/scanner');
const { ServicesProvider, portsLabel } = require('./lib/view');
const { signal, exited } = require('./lib/stop');
const { probe, urlFor, taken } = require('./lib/http');
const { plain } = require('./lib/mask');

const VIEW = 'rscode.services.view';
const SCHEME = 'rscode-service';
const CMD = name => `rscode.services.${name}`;

/** The first line of an error: it may quote what a tool printed. */
const reason = error => plain(String(error.message).split('\n')[0]);

const describeRow = row => `${row.name} on ${row.ports.map(port => `port ${port}`).join(', ')}`;

exports.activate = context => {
	const register = (name, handler) => context.subscriptions.push(vscode.commands.registerCommand(CMD(name), handler));
	const setContext = (key, value) => void vscode.commands.executeCommand('setContext', `rscode.services.${key}`, value);
	const system = createSystem();
	if (!system) {
		setContext('state', 'unsupported');
		for (const name of ['freePort', 'refresh', 'stopOrphaned']) {
			register(name, () => vscode.window.showInformationMessage('Running Services is available on macOS and Linux.'));
		}
		return;
	}

	const provider = new ServicesProvider(vscode);
	const view = vscode.window.createTreeView(VIEW, { treeDataProvider: provider, showCollapseAll: false });
	let loaded = false;
	const scanner = new Scanner({
		system,
		home: os.homedir(),
		folders: () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath),
		trusted: () => vscode.workspace.isTrusted,
		terminals: async () => new Set((await Promise.all(vscode.window.terminals.map(terminal => terminal.processId))).filter(Boolean)),
		onRows: ({ rows, error }) => {
			if (error) {
				view.message = loaded ? `The list is old: ${reason(error)}` : undefined;
				setContext('state', loaded ? '' : 'failed');
				return;
			}
			loaded = true;
			provider.update(rows);
			const mine = rows.some(row => row.group !== 'system');
			view.message = rows.length && !mine ? 'Nothing of yours is listening.' : undefined;
			setContext('state', rows.length ? '' : 'empty');
			setContext('orphans', orphans(rows).length > 0);
		},
	});
	const orphans = rows => rows.filter(row => row.group === 'project' && row.by === 'orphaned' && row.canStop);
	const rescan = () => scanner.scan().catch(() => undefined);
	const watch = () => {
		scanner.setActive(view.visible && vscode.window.state.focused);
		// A view shown in a window without the focus is read once rather than left empty.
		if (view.visible && !scanner.active) {
			void rescan();
		}
	};
	/** A reading taken after a change: the one in flight may predate it. */
	const reread = async () => {
		await scanner.pending?.catch(() => undefined);
		return rescan();
	};

	setContext('state', 'loading');
	context.subscriptions.push(view, scanner, view.onDidChangeVisibility(watch), vscode.window.onDidChangeWindowState(watch));

	const commandLines = new Map();
	const documentChanged = new vscode.EventEmitter();
	context.subscriptions.push(
		vscode.workspace.registerTextDocumentContentProvider(SCHEME, { onDidChange: documentChanged.event, provideTextDocumentContent: uri => commandLines.get(uri.path) ?? '' }),
		vscode.workspace.onDidCloseTextDocument(document => document.uri.scheme === SCHEME && commandLines.delete(document.uri.path)),
	);

	async function showCommand(row) {
		if (!row?.pid) {
			return;
		}
		// The environment is read only for the process that is still the one shown.
		const current = await system.one(row.pid);
		const names = current?.started === row.started ? await system.envNames(row.pid, current.command).catch(() => []) : [];
		const path = `/${row.pid} ${row.name.replace(/[/\\?#]/g, ' ')}`;
		commandLines.set(path, [
			`${describeRow(row)}, process ${row.pid}`,
			'',
			'Working directory',
			`  ${row.cwd ?? 'not readable'}`,
			'',
			'Command (secrets are masked)',
			`  ${row.command}`,
			'',
			'Environment variable names (values are never read into this document)',
			...(names.length ? names.map(name => `  ${name}`) : ['  not readable']),
			'',
		].join('\n'));
		const uri = vscode.Uri.from({ scheme: SCHEME, path });
		documentChanged.fire(uri);
		await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: true });
	}

	const pickPort = async row => (row.ports.length === 1 ? row.ports[0] : Number((await vscode.window.showQuickPick(row.ports.map(String), { placeHolder: `Port of ${row.name}` })) ?? 0));

	async function openInBrowser(row) {
		const port = row && (await pickPort(row));
		if (!port) {
			return;
		}
		const url = await probe(port, row.host);
		if (url) {
			await vscode.env.openExternal(vscode.Uri.parse(url));
		} else {
			void vscode.window.showInformationMessage(`Port ${port} does not answer HTTP.`);
		}
	}

	async function copyUrl(row) {
		const port = row && (await pickPort(row));
		if (port) {
			await vscode.env.clipboard.writeText(urlFor(port, row.host));
		}
	}

	async function goToTerminal(row) {
		for (const terminal of vscode.window.terminals) {
			if ((await terminal.processId) === row?.terminal) {
				terminal.show();
				return;
			}
		}
		void vscode.window.showInformationMessage('That terminal is closed.');
	}

	async function stopContainer(row) {
		const action = 'Stop Container';
		const detail = `Docker container ${row.name} (${row.image}). Whatever it has not written to a volume stays in the stopped container; open connections are dropped.`;
		if ((await vscode.window.showWarningMessage(`Stop ${describeRow(row)}?`, { modal: true, detail }, action)) !== action) {
			return;
		}
		await dockerStop(row);
	}

	async function dockerStop(row) {
		await run(scanner.docker, ['stop', row.container], { timeout: 30_000 }).catch(error => void vscode.window.showErrorMessage(`Could not stop ${row.name}: ${reason(error)}`));
		scanner.containers.after = 0;
		await reread();
	}

	const REFUSALS = {
		changed: 'was not stopped: its process id now belongs to another process.',
		refused: 'was not stopped: it is not yours to stop.',
	};

	/** SIGTERM, then an offer of SIGKILL for what is still there after the grace period. */
	async function terminate(rows) {
		const stubborn = [];
		await Promise.all(rows.map(async row => {
			const result = await signal(system, row, 'SIGTERM');
			if (REFUSALS[result]) {
				void vscode.window.showWarningMessage(`${describeRow(row)} ${REFUSALS[result]}`);
			} else if (result === 'sent' && !(await exited(system, row))) {
				stubborn.push(row);
			}
		}));
		await reread();
		if (!stubborn.length) {
			return;
		}
		const force = 'Force Stop';
		const names = stubborn.map(row => `${describeRow(row)} (process ${row.pid})`).join('\n');
		// Not awaited: the notification may stay unanswered for hours.
		void vscode.window.showWarningMessage(`${stubborn.length === 1 ? stubborn[0].name : `${stubborn.length} processes`} did not exit after 5 seconds.`, force).then(async choice => {
			if (choice !== force) {
				return;
			}
			const confirmed = await vscode.window.showWarningMessage('Force stop?', { modal: true, detail: `${names}\n\nThe process gets no chance to save anything.` }, force);
			if (confirmed === force) {
				for (const row of stubborn) {
					const result = await signal(system, row, 'SIGKILL');
					if (REFUSALS[result]) {
						void vscode.window.showWarningMessage(`${describeRow(row)} ${REFUSALS[result]}`);
					}
				}
				await reread();
			}
		});
	}

	async function stop(row) {
		if (!row?.canStop) {
			return;
		}
		if (row.container) {
			return stopContainer(row);
		}
		const action = 'Stop';
		const detail = `Process ${row.pid}${row.cwd ? ` in ${row.cwd}` : ''}\n${row.command.slice(0, 300)}\n\nIts open connections and anything it keeps only in memory are lost.`;
		if ((await vscode.window.showWarningMessage(`Stop ${describeRow(row)}?`, { modal: true, detail }, action)) === action) {
			await terminate([row]);
		}
	}

	async function stopOrphaned() {
		const result = await rescan();
		const found = orphans(result?.rows ?? []);
		if (!found.length) {
			void vscode.window.showInformationMessage('No orphaned process of this project is listening.');
			return;
		}
		const picked = await vscode.window.showQuickPick(
			found.map(row => ({ label: `${portsLabel(row.ports)}  ${row.name}`, description: `process ${row.pid}`, detail: row.command.slice(0, 200), picked: true, row })),
			{ canPickMany: true, placeHolder: 'Orphaned processes of this project to stop', matchOnDetail: true },
		);
		if (!picked?.length) {
			return;
		}
		const action = 'Stop';
		const detail = `${picked.map(item => `${describeRow(item.row)} (process ${item.row.pid})`).join('\n')}\n\nTheir open connections and anything they keep only in memory are lost.`;
		if ((await vscode.window.showWarningMessage(`Stop ${picked.length} orphaned process${picked.length === 1 ? '' : 'es'}?`, { modal: true, detail }, action)) === action) {
			await terminate(picked.map(item => item.row));
		}
	}

	async function freePort(given) {
		const text = typeof given === 'number' ? String(given) : await vscode.window.showInputBox({
			title: 'Free a Port',
			prompt: 'Port number, for example the one in an EADDRINUSE or "address already in use" error.',
			placeHolder: '3000',
			validateInput: value => (/^\s*\d+\s*$/.test(value) && Number(value) >= 1 && Number(value) <= 65535 ? undefined : 'A port is a number from 1 to 65535.'),
		});
		const port = Number(text);
		if (!port) {
			return;
		}
		await scanner.pending?.catch(() => undefined);
		const result = await rescan();
		if (!result) {
			void vscode.window.showErrorMessage('Listening processes could not be read.');
			return;
		}
		const holders = result.rows.filter(row => row.ports.includes(port));
		if (!holders.length) {
			const hidden = result.hidden.has(port) || (await taken(port));
			void vscode.window.showInformationMessage(hidden ? `Port ${port} is taken by a process you cannot see, most likely of another user or the system.` : `Port ${port} is free.`);
			return;
		}
		const row = holders.length === 1 ? holders[0] : (await vscode.window.showQuickPick(
			holders.map(row => ({ label: row.name, description: row.container ? 'Docker' : `process ${row.pid}`, detail: row.cwd, row })),
			{ placeHolder: `Holders of port ${port}` },
		))?.row;
		if (!row) {
			return;
		}
		const stopAction = row.container ? 'Stop Container' : 'Stop';
		const show = 'Show Command';
		const detail = [
			row.container ? `Docker container, image ${row.image}` : `Process ${row.pid}${row.by ? `, ${row.by === 'orphaned' ? 'orphaned' : `started by ${row.by}`}` : ''}`,
			row.cwd,
			row.command?.slice(0, 300),
			row.canStop ? '' : 'It cannot be stopped from here.',
		].filter(Boolean).join('\n');
		const actions = [...(row.canStop ? [stopAction] : []), ...(row.pid ? [show] : [])];
		const choice = await vscode.window.showWarningMessage(`Port ${port} is held by ${row.name}.`, { modal: true, detail: `${detail}${row.canStop ? '\n\nStopping drops its open connections and anything it keeps only in memory.' : ''}` }, ...actions);
		if (choice === show) {
			await showCommand(row);
		} else if (choice === stopAction) {
			// This dialog named what is lost: no second question.
			await (row.container ? dockerStop(row) : terminate([row]));
		}
	}

	register('refresh', () => {
		scanner.containers.after = 0;
		scanner.places.at = 0;
		return reread();
	});
	register('freePort', freePort);
	register('openInBrowser', openInBrowser);
	register('copyUrl', copyUrl);
	register('showCommand', showCommand);
	register('goToTerminal', goToTerminal);
	register('stop', stop);
	register('stopOrphaned', stopOrphaned);
	watch();
};
