'use strict';
// DAP debugProtocol.d.ts: a variablesReference identifies a container during one
// stop. It says nothing about the physical object or ownership of its children.
const RESUME = new Set(['continue', 'next', 'stepIn', 'stepOut', 'stepBack', 'reverseContinue']);
const RESET = new Set(['goto', 'restart', 'restartFrame', 'disconnect', 'terminate']);
const MAX_SCOPES = 12, DEPTH = 6, WIDTH = 96, MAX_READS = 96, MAX_NODES = 768, MAX_EDGES = 2048;
const STALE = 'The selected frame changed. Capture the memory graph again.';
const TIMEOUT = Symbol('timeout');
class FrameError extends Error {}

const reference = id => Number.isInteger(id) && id > 0 && id < 0x80000000;
const label = (value, fallback) => typeof value === 'string' && value.length <= 160 && /^[\p{L}\p{M}\p{N} _$.:\[\]<>*(),+&?!@#-]+$/u.test(value) ? value.trim() || fallback : fallback;
const countOf = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;

function expandable(variable) {
	const hint = variable?.presentationHint;
	const attrs = hint?.attributes;
	return reference(variable?.variablesReference) && !hint?.lazy &&
		(attrs == null || (Array.isArray(attrs) && attrs.length <= 32 && !attrs.includes('hasSideEffects')));
}

function object(variable) {
	const type = label(variable.type, 'Object');
	let kind = 'object';
	if (countOf(variable.indexedVariables) || /\[\]$|^(?:Array|List|Vec)(?:<|$)|^\[.*\]$/i.test(type)) kind = 'array';
	else if (variable.presentationHint?.kind === 'method' || /^(?:function|closure)$/i.test(type) || type.includes('->')) kind = 'closure';
	const node = { kind, type };
	const address = variable.memoryReference;
	if (typeof address === 'string' && /^0x[\da-f]{1,16}$/i.test(address)) node.address = address;
	return node;
}

async function collect(request, frameId, context) {
	const first = await request('scopes', { frameId });
	if (first === TIMEOUT) throw new FrameError('The debugger took too long to return scopes for this frame.');
	const scopes = first?.scopes;
	if (!Array.isArray(scopes)) throw new FrameError('The debugger did not return scopes for the selected frame.');
	const nodes = [], edges = [], queue = [];
	const ids = new Map();
	const parent = context?.container?.variablesReference;
	let partial = scopes.length > MAX_SCOPES;
	let selected, fallback, names = 0;
	function add(item, depth) {
		const ref = item.variablesReference;
		if (ids.has(ref)) return ids.get(ref);
		if (nodes.length >= MAX_NODES) return;
		const id = nodes.length;
		ids.set(ref, id);
		nodes.push(depth ? object(item) : { kind: 'scope', type: label(item.name, 'Scope'), root: true });
		if (depth >= DEPTH) partial = true;
		else queue.push({ id, ref, depth, count: countOf(item.indexedVariables) + countOf(item.namedVariables) });
		return id;
	}

	for (const scope of scopes.slice(0, MAX_SCOPES)) {
		if (!reference(scope?.variablesReference) || scope.expensive || scope.presentationHint === 'registers' || /^registers$/i.test(label(scope.name, ''))) {
			partial = true;
			continue;
		}
		add(scope, 0);
	}
	// Breadth first, so the limits preserve all shallow references before long chains.
	for (let i = 0; i < queue.length; i++) {
		if (i >= MAX_READS || edges.length >= MAX_EDGES) { partial = true; break; }
		const { id, ref, depth, count } = queue[i];
		const reply = await request('variables', { variablesReference: ref, start: 0, count: WIDTH + 1 });
		if (reply === TIMEOUT) {
			if (!edges.length) throw new FrameError('The debugger took too long to return variables for this frame.');
			partial = true;
			break;
		}
		if (!Array.isArray(reply?.variables)) { partial = true; continue; }
		const children = reply.variables;
		let complete = children.length <= WIDTH && count <= children.length;
		const sameContainer = parent == null || parent === ref;
		for (const child of children.slice(0, WIDTH)) {
			if (edges.length >= MAX_EDGES) { complete = false; break; }
			// Count names before filtering. A hidden namesake makes a fresh handle ambiguous.
			const sameName = context && context.variable.name === child?.name;
			if (sameName && sameContainer) names++;
			if (child?.variablesReference === 0) continue;
			if (!expandable(child)) { partial = true; continue; }
			const to = add(child, depth + 1);
			if (to === undefined) { partial = true; continue; }
			edges.push({ from: id, to, label: label(child.name, 'member') });
			if (sameName) {
				if (context.variable.variablesReference === child.variablesReference) selected = to;
				else if (sameContainer) fallback = to;
			}
		}
		if (!complete) {
			partial = true;
			if (sameContainer) fallback = undefined;
		}
	}
	if (!edges.length) throw new FrameError('The selected frame has no accessible expandable variables.');
	if (names === 1 && (parent != null || !partial)) selected ??= fallback;
	if (context && selected === undefined) throw new FrameError('The selected variable could not be identified in this frame.');
	return { source: 'frame', nodes, edges, partial, selected };
}

function createFrameProvider(vscode) {
	const { debug } = vscode;
	const sessions = new Map();
	const local = session => vscode.workspace.isTrusted && !vscode.env?.remoteName && session?.id && !session.configuration?.noDebug &&
		(!session.workspaceFolder || session.workspaceFolder.uri?.scheme === 'file');
	let current;

	function end(state) {
		if (!state || sessions.get(state.session.id) !== state) return;
		if (current?.state === state) current.cancel();
		sessions.delete(state.session.id);
	}

	function createDebugAdapterTracker(session) {
		end(sessions.get(session.id));
		if (!local(session)) return;
		// An all-threads stop has no thread list. Store the default and only the
		// threads whose subsequent stop or resume changed that default.
		const state = { session, allStopped: false, exceptions: new Set() };
		sessions.set(session.id, state);
		const stop = () => end(state);
		const invalidate = () => {
			if (current?.state === state) current.cancel();
		};
		const change = (stopped, thread) => {
			if (!Number.isSafeInteger(thread) || current?.frame.threadId === thread) invalidate();
			if (!Number.isSafeInteger(thread)) {
				state.allStopped = stopped;
				state.exceptions.clear();
			} else if (state.allStopped === stopped) state.exceptions.delete(thread);
			else state.exceptions.add(thread);
		};
		return {
			onWillReceiveMessage(message) {
				if (message.type !== 'request') return;
				// Stepping need not emit a continued event. Even the same frame ID can be reused.
				if (RESUME.has(message.command)) change(false, message.arguments?.singleThread === true ? message.arguments.threadId : undefined);
				if (RESET.has(message.command)) change(false);
				if (message.command === 'setVariable' || message.command === 'setExpression') invalidate();
			},
			onDidSendMessage(message) {
				if (message.type !== 'event') return;
				const body = message.body;
				switch (message.event) {
					case 'stopped':
						if (body?.allThreadsStopped === true) change(true);
						else if (Number.isSafeInteger(body?.threadId)) change(true, body.threadId);
						else invalidate();
						break;
					case 'continued': change(false, body?.allThreadsContinued === false ? body.threadId : undefined); break;
					case 'thread':
						if (body?.reason === 'exited' || body?.reason === 'started') change(false, body.threadId);
						break;
					case 'exited': case 'terminated': case 'process': change(false); break;
					case 'invalidated': invalidate(); break;
				}
			},
			onWillStopSession: stop, onExit: stop, onError: stop,
		};
	}

	async function capture(signal, context) {
		signal.throwIfAborted();
		const session = debug.activeDebugSession;
		const frame = debug.activeStackItem;
		const state = sessions.get(session?.id);
		if (!local(session) || state?.session !== session || frame?.session !== session ||
			!Number.isSafeInteger(frame.frameId) || !Number.isSafeInteger(frame.threadId) ||
			state.allStopped === state.exceptions.has(frame.threadId)) {
			throw new FrameError('Pause the debugger and select a stack frame in a trusted local window.');
		}
		if (context && (context.sessionId !== session.id || typeof context.variable?.name !== 'string' || !expandable(context.variable))) {
			throw new FrameError('Select an expandable variable in the active frame.');
		}

		current?.cancel();
		let interrupt;
		const interrupted = new Promise(resolve => { interrupt = resolve; });
		const owner = current = { state, frame, cancel() {
			if (current === owner) current = undefined;
			interrupt();
		} };
		const timer = setTimeout(() => interrupt(TIMEOUT), 10_000);
		signal.addEventListener('abort', owner.cancel, { once: true });
		function check() {
			signal.throwIfAborted();
			if (current !== owner || !local(session) || debug.activeDebugSession !== session || !sameFrame(debug.activeStackItem, frame)) throw new FrameError(STALE);
		}
		async function request(command, args) {
			check();
			// customRequest has no cancellation token. Drop late results and keep
			// adapter diagnostics, which may contain values or paths, out of the graph.
			const reply = await Promise.race([Promise.resolve(session.customRequest(command, args)).catch(() => undefined), interrupted]);
			check();
			return reply;
		}
		try {
			const graph = await collect(request, frame.frameId, context);
			check();
			return graph;
		} catch (error) {
			signal.throwIfAborted();
			if (error instanceof FrameError) throw error;
			throw new FrameError('The debugger could not read the selected frame.');
		} finally {
			clearTimeout(timer);
			signal.removeEventListener('abort', owner.cancel);
			if (current === owner) current = undefined;
		}
	}

	function sameFrame(a, b) {
		return a?.session === b.session && a.threadId === b.threadId && a.frameId === b.frameId;
	}

	const subscriptions = [
		debug.registerDebugAdapterTrackerFactory('*', { createDebugAdapterTracker }),
		debug.onDidTerminateDebugSession(session => {
			const state = sessions.get(session.id);
			if (state?.session === session) end(state);
		}),
		debug.onDidChangeActiveDebugSession(session => { if (current && session !== current.state.session) current.cancel(); }),
		debug.onDidChangeActiveStackItem(frame => { if (current && !sameFrame(frame, current.frame)) current.cancel(); }),
	];
	return { capture, dispose() {
		current?.cancel();
		for (const subscription of subscriptions.splice(0)) subscription.dispose();
		sessions.clear();
	} };
}

module.exports = { createFrameProvider, FrameError };
