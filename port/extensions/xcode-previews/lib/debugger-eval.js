'use strict';
// Calls the kit through the debugger: an expression evaluated by lldb-dap runs on the stopped thread, so the view
// hierarchy can be read while the app is paused at a breakpoint, when the kit's own threads cannot run.
const SAFE_PATH = /^\/[\w./@+ -]+$/;
const BACKTICK = '`';

const lldb = expression => `${BACKTICK}expression -l objc ${expression}`;

function assertPath(value) {
	if (typeof value !== 'string' || !SAFE_PATH.test(value) || value.includes('..')) {
		throw new Error('The path cannot go into a debugger expression.');
	}
	return value;
}

// RTLD_DEFAULT is -2 on Darwin. Symbols without debug info need their types cast.
const loadedExpression = () => lldb('-- (int)((void *)dlsym((void *)-2, "RSInspectorDump") != 0)');
const dlopenExpression = dylib => lldb(`-- (void *)dlopen("${assertPath(dylib)}", 2)`);
const requestExpression = dir => lldb(`-- (int)RSInspectorRequest("${assertPath(dir)}")`);
const dumpExpression = dir => lldb(`-- (const char *)RSInspectorDump("${assertPath(dir)}")`);

/** The last integer of lldb's "(int) $0 = 1" style answer. */
function resultNumber(text) {
	const match = /=\s*(-?\d+|0x[0-9a-f]+)\s*$/im.exec(String(text).trim());
	return match ? Number(match[1]) : undefined;
}

/**
 * `session` has customRequest(command, args). Pauses a running app, evaluates on the main thread's top frame and
 * resumes what it paused. Resolves { frameId, resume } .
 */
async function enterMainThread(session, { settleMs = 3000, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
	// lldb-dap answers "notStopped" while the app runs, and an empty stack from a thread that is not stopped.
	const stopped = async () => {
		const { threads } = await session.customRequest('threads');
		// lldb-dap names threads by index: "Thread 1" is the main thread.
		const main = threads.find(thread => /main|^Thread 1\b/i.test(thread.name)) ?? threads[0];
		const frame = main ? (await session.customRequest('stackTrace', { threadId: main.id, startFrame: 0, levels: 1 })).stackFrames?.[0] : undefined;
		return frame ? { main, frame } : undefined;
	};
	let found = await stopped().catch(() => undefined);
	let paused = false;
	if (!found) {
		await session.customRequest('pause', { threadId: 1 });
		paused = true;
		for (const end = Date.now() + settleMs; !found && Date.now() < end; ) {
			await wait(50);
			found = await stopped().catch(() => undefined);
		}
	}
	if (!found) {
		throw new Error('The app did not stop in time.');
	}
	const { main, frame } = found;
	return { frameId: frame.id, paused, resume: paused ? () => session.customRequest('continue', { threadId: main.id }).catch(() => {}) : async () => {} };
}

async function evaluate(session, frameId, expression) {
	const result = await session.customRequest('evaluate', { expression, context: 'repl', frameId });
	return String(result?.result ?? '');
}

/**
 * Writes the hierarchy of the debugged app into `dir`. `loadKit` is asked once when the library is missing and returns
 * the dylib path to load, or undefined when the user declines.
 */
async function dumpThroughDebugger(session, dir, { loadKit, waitForFile = waitFor, ...options } = {}) {
	const { frameId, resume, paused } = await enterMainThread(session, options);
	let resumed = false;
	try {
		if (resultNumber(await evaluate(session, frameId, loadedExpression())) !== 1) {
			const dylib = await loadKit?.();
			if (!dylib) {
				return { declined: true };
			}
			if (!resultNumber(await evaluate(session, frameId, dlopenExpression(dylib)))) {
				throw new Error('The debugger could not load the inspector library into the app.');
			}
		}
		if (paused) {
			// We stopped it at an arbitrary point: let the app read itself at a safe one.
			if (resultNumber(await evaluate(session, frameId, requestExpression(dir))) !== 1) {
				throw new Error('The inspector did not accept the request.');
			}
			await resume();
			resumed = true;
			return { file: await waitForFile(`${dir}/hierarchy.json`) };
		}
		const answer = (await evaluate(session, frameId, dumpExpression(dir))).trim();
		const file = /"(\/[^"]+hierarchy\.json)"/.exec(answer)?.[1];
		if (!file) {
			throw new Error(`The inspector did not answer: ${answer.slice(0, 200)}`);
		}
		return { file };
	} finally {
		if (!resumed) {
			await resume();
		}
	}
}

async function waitFor(file, { timeoutMs = 15_000 } = {}) {
	const fs = require('node:fs');
	for (const end = Date.now() + timeoutMs; Date.now() < end; ) {
		if (fs.existsSync(file)) {
			return file;
		}
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	throw new Error('The app did not write its view hierarchy in time.');
}

module.exports = { dumpThroughDebugger, requestExpression, enterMainThread, loadedExpression, dlopenExpression, dumpExpression, resultNumber, assertPath };
