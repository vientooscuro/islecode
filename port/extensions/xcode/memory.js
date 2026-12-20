'use strict';
const vscode = require('vscode');

const ADAPTERS = ['lldb-dap', 'sweetpad-lldb'];
const RESUME = new Set(['continue', 'next', 'stepIn', 'stepOut', 'stepBack', 'reverseContinue', 'goto', 'restart', 'restartFrame']);
const COUNT = 256;
const READ_TIMEOUT = 10_000;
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
		if (!local() || !session.id || !ADAPTERS.includes(session.type) || (session.workspaceFolder && session.workspaceFolder.uri?.scheme !== 'file')) return;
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
				if (message.command === 'disconnect' || message.command === 'terminate') {
					if (message.arguments?.restart) change(false);
					else stop();
				}
			},
			onDidSendMessage(message) {
				if (message.type !== 'event') return;
				// A process can exit and restart without replacing its adapter.
				if (message.event === 'stopped') change(true);
				if (message.event === 'continued' || message.event === 'terminated' || message.event === 'exited') change(false);
				if (message.event === 'memory' && current?.state === state) current.invalidate(message.body);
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
		const frame = vscode.debug.activeStackItem;
		if (frame && frame.session.id !== sessionId) return;
		let threadId = frame?.threadId, frameId = frame?.frameId;
		close();
		const { page, makeNonce } = require('./lib/webview-page');
		const root = vscode.Uri.joinPath(context.extensionUri, 'webview');
		const panel = vscode.window.createWebviewPanel('rscode.xcode.memory', 'Memory', vscode.ViewColumn.Active, {
			enableScripts: true, enableForms: false, localResourceRoots: [root], retainContextWhenHidden: false,
		});
		const owner = current = { state, panel, invalidate };
		const { webview } = panel;
		const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(root, file)).toString();
		const label = name.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 160);
		let offset = 0, ready = false, queued = false, changed = false, pending;

		function moved(item) {
			return item && (item.session.id !== sessionId || (threadId != null && item.threadId !== threadId) ||
				(frameId != null && item.frameId != null && item.frameId !== frameId));
		}

		function send(content) {
			if (current !== owner || !ready || !panel.visible) return;
			if (!active(state) || moved(vscode.debug.activeStackItem)) return close();
			return Promise.resolve(webview.postMessage({ type: 'page', name: label, offset, count: COUNT, ...content })).catch(() => {});
		}

		function invalidate(body) {
			if (body?.memoryReference !== memoryReference || changed || queued) return;
			const { offset: start, count } = body;
			if (Number.isSafeInteger(start) && Number.isSafeInteger(count) && (count <= 0 || start >= offset + COUNT || start + count <= offset)) return;
			if (pending) pending.obsolete = true;
			changed = true;
			void send({ changed: true });
		}

		// customRequest has no cancellation token. Coalesce a restored page or an explicit
		// refresh behind the current request and ignore replies after its deadline.
		async function read() {
			if (current !== owner || !ready || !panel.visible || !queued || pending) return;
			const session = active(state);
			if (!session || moved(vscode.debug.activeStackItem)) return close();
			queued = false;
			const task = pending = {};
			const deadline = new Promise(resolve => {
				task.cancel = () => resolve(null);
				task.timer = setTimeout(task.cancel, READ_TIMEOUT);
				task.timer.unref?.();
			});
			let content;
			try {
				const request = session.customRequest('readMemory', { memoryReference, offset, count: COUNT });
				const result = await Promise.race([request, deadline]);
				content = result === null ? { timeout: true } : decode(result);
			} catch {
				content = { error: true };
			} finally {
				clearTimeout(task.timer);
				pending = undefined;
			}
			return task.obsolete ? read() : send(content);
		}

		const stack = vscode.debug.onDidChangeActiveStackItem?.(item => {
			if (!item || current !== owner) return;
			if (moved(item)) return close();
			threadId ??= item.threadId;
			frameId ??= item.frameId;
		});
		const visibility = panel.onDidChangeViewState(() => {
			if (panel.visible) return read();
			// The webview is released when its editor hides. Wait for the new page's ready.
			ready = queued = false;
			if (pending) pending.obsolete = true;
		});
		const messages = webview.onDidReceiveMessage(message => {
			if (current !== owner || !message || typeof message !== 'object' || Object.keys(message).length !== 1) return;
			if (message.type === 'ready') {
				if (pending && !pending.obsolete) return;
				ready = true;
			} else {
				if (!ready || !panel.visible || queued || (pending && !pending.obsolete)) return;
				if (message.type === 'previous' && offset >= COUNT) offset -= COUNT;
				else if (message.type === 'next' && Number.isSafeInteger(offset + COUNT)) offset += COUNT;
				else if (message.type !== 'refresh') return;
			}
			queued = true;
			changed = false;
			return read();
		});
		panel.onDidDispose(() => {
			if (current === owner) current = undefined;
			pending?.cancel();
			stack?.dispose();
			visibility.dispose();
			messages.dispose();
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
