// swift-vscode's `swift.restartLSPServer`, one restart at a time. SweetPad calls it after a build and again when it has
// written buildServer.json, and its client survives neither overlapping restarts nor a server that is too busy to stop
// in 2 s: the client takes the late exit of the old server for the new one's, and then starts none again.
// c-family-owner.js gives swift-vscode this `commands`.
'use strict';
const { execFile } = require('node:child_process');

const COMMAND = 'swift.restartLSPServer';
const queues = new WeakMap();
// The client ends a server that did not stop 2 s after it gave up on it.
const EXIT_LIMIT_MS = 10_000;
const POLL_MS = 50;

const servers = () => new Promise(resolve => {
	execFile('/usr/bin/pgrep', ['-P', String(process.pid), '-f', 'sourcekit-lsp'], (_error, stdout) => resolve((stdout ?? '').split('\n').filter(Boolean).map(Number)));
});

const isAlive = pid => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function exited(pids) {
	const end = Date.now() + EXIT_LIMIT_MS;
	while (pids.some(isAlive) && Date.now() < end) {
		await new Promise(resolve => setTimeout(resolve, POLL_MS));
	}
}

/** `restart` for overlapping callers: the calls during a run share one more run after it. */
function oneAtATime(restart, { list = servers, gone = exited } = {}) {
	let running;
	let next;
	const run = async (args, client, folder) => {
		const old = client ? [client.serverProcess?.pid].filter(Number.isInteger) : await list();
		const invoke = () => {
			if (!client) return restart(...args);
			const folders = client.addedFolders;
			if (folders.length === 1 && folders[0] === folder) return client.restart();
		};
		try {
			return await invoke();
		} catch {
			// The client is stopped now. Once the old server is gone too, a restart only starts a new one.
			await gone(old);
			return invoke();
		}
	};
	const call = (...args) => {
		if (running) {
			return next ??= running.catch(() => { }).then(() => {
				next = undefined;
				return call(...args);
			});
		}
		running = run(args).finally(() => running = undefined);
		return running;
	};
	// A saved dependency only needs a refresh when no build or explicit restart is already doing it.
	call.forClient = (client, folder) => running ??= run([], client, folder).finally(() => running = undefined);
	return call;
}

/** `vscode.commands` whose `registerCommand` wraps the restart command. */
function withOneRestart(commands, options) {
	const registerCommand = (id, handler, thisArg) => {
		if (id !== COMMAND) return commands.registerCommand(id, handler, thisArg);
		const queue = oneAtATime(handler.bind(thisArg), options);
		queues.set(proxy, queue);
		return commands.registerCommand(id, queue, thisArg);
	};
	const proxy = Object.create(commands, { registerCommand: { value: registerCommand } });
	return proxy;
}

const restartClient = (commands, client, folder) => queues.get(commands)?.forClient(client, folder);

module.exports = { oneAtATime, withOneRestart, restartClient };
