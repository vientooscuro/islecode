'use strict';
const vscode = require('vscode');

const ADAPTERS = ['lldb-dap', 'sweetpad-lldb'];
const RESUME = new Set(['continue', 'next', 'stepIn', 'stepOut', 'stepBack', 'reverseContinue', 'goto', 'restart', 'restartFrame']);
const COUNT = 256;
const local = () => vscode.workspace.isTrusted && !vscode.env.remoteName;

// DAP readMemory returns a numeric address, independent of its opaque memoryReference.
function decode({ address, data = '', unreadableBytes = 0 }) {
	if (typeof address !== 'string' || !/^(0x[\da-f]{1,16}|\d{1,20})$/i.test(address) || BigInt(address) > 0xffffffffffffffffn ||
		typeof data !== 'string' || data.length > 4 * Math.ceil(COUNT / 3) || !Number.isSafeInteger(unreadableBytes) || unreadableBytes < 0) throw new Error();
	const bytes = Buffer.from(data, 'base64');
	if (bytes.length > COUNT || bytes.toString('base64') !== data) throw new Error();
	return { address: '0x' + BigInt(address).toString(16), bytes: [...bytes.subarray(0, Math.max(0, COUNT - unreadableBytes))] };
}

function register(context) {
	const sessions = new Map();
	let current;

	function close() {
		const owner = current;
		current = undefined;
		owner?.panel.dispose();
	}

	function active(state) {
		const session = vscode.debug.activeDebugSession;
		if (local() && state?.stopped && sessions.get(state.id) === state && session?.id === state.id && session.type === state.type) return session;
	}

	function end(state) {
		if (!state || sessions.get(state.id) !== state) return;
		if (current?.state === state) close();
		sessions.delete(state.id);
	}

	function createDebugAdapterTracker(session) {
		if (!local() || !session.id || !ADAPTERS.includes(session.type) || (session.workspaceFolder && session.workspaceFolder.uri.scheme !== 'file')) return;
		end(sessions.get(session.id));
		const state = { id: session.id, type: session.type, stopped: false };
		sessions.set(state.id, state);
		const stop = () => end(state);
		const change = stopped => {
			// A step need not emit a continued event. A second stop still invalidates the old reference.
			if (current?.state === state) close();
			state.stopped = stopped;
		};
		return {
			onWillReceiveMessage(message) {
				if (message.type !== 'request') return;
				if (RESUME.has(message.command)) change(false);
				if (message.command === 'disconnect' || message.command === 'terminate') stop();
			},
			onDidSendMessage(message) {
				if (message.type !== 'event') return;
				if (message.event === 'stopped' || message.event === 'continued') change(message.event === 'stopped');
				if (message.event === 'terminated' || message.event === 'exited') stop();
			},
			onWillStopSession: stop, onExit: stop, onError: stop,
		};
	}

	function inspect(...args) {
		const target = args[0];
		if (args.length !== 1 || !target || typeof target !== 'object' || Array.isArray(target) || Object.keys(target).length !== 3) return;
		const { sessionId, memoryReference, name } = target;
		const state = sessions.get(sessionId);
		if (typeof sessionId !== 'string' || typeof memoryReference !== 'string' || !memoryReference || typeof name !== 'string' || !active(state)) return;
		close();
		const { page, makeNonce } = require('./lib/webview-page');
		const root = vscode.Uri.joinPath(context.extensionUri, 'webview');
		const panel = vscode.window.createWebviewPanel('rscode.xcode.memory', 'Memory', vscode.ViewColumn.Active, {
			enableScripts: true, enableForms: false, localResourceRoots: [root], retainContextWhenHidden: false,
		});
		const owner = current = { state, panel };
		const { webview } = panel;
		const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(root, file)).toString();
		const label = name.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 160);
		let offset = 0, ready = false, reading = false;
		panel.onDidDispose(() => {
			if (current === owner) current = undefined;
		});
		webview.onDidReceiveMessage(async message => {
			if (current !== owner || !panel.visible || reading || !message || typeof message !== 'object' || Object.keys(message).length !== 1) return;
			const session = active(state);
			if (!session) return close();
			if (message.type === 'ready') ready = true;
			else if (!ready) return;
			else if (message.type === 'previous' && offset >= COUNT) offset -= COUNT;
			else if (message.type === 'next' && Number.isSafeInteger(offset + COUNT)) offset += COUNT;
			else if (message.type !== 'refresh') return;

			reading = true;
			let content;
			try {
				content = decode(await session.customRequest('readMemory', { memoryReference, offset, count: COUNT }));
			} catch {
				content = { error: true };
			}
			reading = false;
			if (current !== owner) return;
			if (!active(state)) return close();
			if (panel.visible) await Promise.resolve(webview.postMessage({ type: 'page', name: label, offset, count: COUNT, ...content })).catch(() => {});
		});
		webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('memory.js'), styleUri: uri('memory.css'), title: 'Memory' });
	}

	return [
		...ADAPTERS.map(type => vscode.debug.registerDebugAdapterTrackerFactory(type, { createDebugAdapterTracker })),
		vscode.debug.onDidTerminateDebugSession(session => end(sessions.get(session.id))),
		vscode.debug.onDidChangeActiveDebugSession(() => { if (current && !active(current.state)) close(); }),
		vscode.commands.registerCommand('rscode.xcode.inspectMemory', inspect),
		{ dispose() { close(); sessions.clear(); } },
	];
}

module.exports = { register };
