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
const loadedExpression = () => lldb('-- (int)({ const int *ready = (const int *)dlsym((void *)-2, "RSInspectorReady"); ready ? *ready : ((void *)dlsym((void *)-2, "RSInspectorDump") ? -1 : 0); })');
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
async function enterMainThread(session, { settleMs = 3000, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), getStop = () => undefined, signal } = {}) {
	// lldb-dap answers "notStopped" while the app runs, and an empty stack from a thread that is not stopped.
	let threadId = 1;
	const stopped = async () => {
		try {
			return await topFrame();
		} catch (error) {
			if (!/\bnotStopped\b/i.test(error.message)) {
				throw error;
			}
			return undefined;
		}
	};
	const topFrame = async () => {
		signal?.throwIfAborted();
		const { threads } = await session.customRequest('threads');
		const frameFor = async threadId => {
			const { stackFrames } = await session.customRequest('stackTrace', { threadId, startFrame: 0, levels: 32 });
			if (!stackFrames?.length) return;
			// A newly attached simulator can still be loading UIKit. Interrupting dyld
			// with another image load can leave the inspector only partly initialized.
			const loading = stackFrames.some(({ name }) => /\b(?:dyld\d*::|mach_o::|_?dlopen\b|_dyld_start\b)/.test(name));
			return { id: stackFrames[0].id, loading };
		};
		const main = threads.find(thread => /^Thread 1\b/i.test(thread.name)) ?? threads.find(thread => /\bcom\.apple\.main-thread\b/i.test(thread.name));
		if (main) {
			threadId = main.id;
			return frameFor(threadId);
		}
		// At a Swift breakpoint lldb-dap may replace the thread with its task, e.g. "View.task ... (Task 1)".
		for (const task of threads.filter(thread => /\(Task \d+\)$/.test(thread.name)).slice(0, 8)) {
			signal?.throwIfAborted();
			const frame = await frameFor(task.id);
			if (frame?.loading) return frame;
			if (frame && resultNumber(await evaluate(session, frame.id, lldb('-- (int)pthread_main_np()'))) === 1) {
				threadId = task.id;
				return frame;
			}
		}
		throw new Error('The debugger did not report the main thread.');
	};
	// The first threads response after a breakpoint can still describe the running process.
	let frame = await stopped();
	if (!frame && settleMs > 0) {
		await wait(50);
		frame = await stopped();
	}
	if (!frame && getStop()) {
		throw new Error('The debugger has stopped but its call stack is not available yet.');
	}
	const loadingError = () => new Error('The app is loading a library. Continue to the screen you want to inspect.');
	const userStop = frame => {
		if (frame.loading) throw loadingError();
		const stop = getStop();
		if (stop?.reason === 'exception' && stop.description !== 'signal SIGSTOP') throw new Error('The app stopped on an exception.');
		return { frameId: frame.id, paused: false, resume: async () => {} };
	};
	if (frame) return userStop(frame);
	// lldb-dap can report a pause as SIGSTOP or a trace stop. A user breakpoint
	// or a crash that won the race with our pause must stay stopped.
	const ownsPause = stop => !stop || stop.reason === 'pause' ||
		(stop.reason === 'exception' && stop.description === 'signal SIGSTOP') ||
		(stop.reason === 'step' && stop.description === 'trace');
	const resume = () => ownsPause(getStop()) ? session.customRequest('continue', { threadId }) : undefined;
	for (const delay of [0, 1000, 1800, 2600]) {
		if (delay) {
			await wait(delay);
			signal?.throwIfAborted();
			if (getStop()) {
				const next = await stopped();
				if (next) return userStop(next);
				throw new Error('The debugger has stopped but its call stack is not available yet.');
			}
		}
		signal?.throwIfAborted();
		await session.customRequest('pause', { threadId });
		try {
			let top;
			for (const end = Date.now() + settleMs; Date.now() < end && !top; ) {
				await wait(50);
				top = await stopped();
			}
			if (!top) throw new Error('The app did not stop in time.');
			if (!ownsPause(getStop())) return userStop(top);
			if (!top.loading) return { frameId: top.id, paused: true, resume };
		} catch (error) {
			await resume();
			throw error;
		}
		await resume();
	}
	throw new Error('The app is still loading. Try again when the screen is visible.');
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
		options.signal?.throwIfAborted();
		const state = async () => resultNumber(await evaluate(session, frameId, loadedExpression()));
		let ready = await state();
		if (ready === undefined) throw new Error('The debugger could not check the inspector. Wait until the app is ready and try again.');
		if (ready === 0) {
			options.signal?.throwIfAborted();
			const dylib = await loadKit?.();
			if (!dylib) {
				return { declined: true };
			}
			options.signal?.throwIfAborted();
			if (!resultNumber(await evaluate(session, frameId, dlopenExpression(dylib)))) {
				throw new Error('The debugger could not load the inspector library. Restart the app before trying again.');
			}
			options.signal?.throwIfAborted();
			ready = await state();
		}
		if (ready !== 1) throw new Error('The inspector did not finish initializing. Restart the app before trying again.');
		options.signal?.throwIfAborted();
		if (paused) {
			// We stopped it at an arbitrary point: let the app read itself at a safe one.
			const response = await evaluate(session, frameId, requestExpression(dir));
			if (resultNumber(response) !== 1) {
				throw new Error(`The inspector did not accept the request. ${response.trim().slice(0, 200)}`);
			}
			resumed = true;
			await resume();
			return { file: await waitForFile(`${dir}/hierarchy.json`, { signal: options.signal }) };
		}
		const answer = (await evaluate(session, frameId, dumpExpression(dir))).trim();
		const file = /"(\/[^"]+hierarchy\.json)"/.exec(answer)?.[1];
		if (file !== `${dir}/hierarchy.json`) {
			throw new Error(`The inspector did not answer: ${answer.slice(0, 200)}`);
		}
		return { file };
	} finally {
		if (!resumed) {
			await resume();
		}
	}
}

async function waitFor(file, { timeoutMs = 15_000, signal } = {}) {
	const fs = require('node:fs');
	for (const end = Date.now() + timeoutMs; Date.now() < end; ) {
		signal?.throwIfAborted();
		if (fs.existsSync(file)) {
			return file;
		}
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	throw new Error('The app did not write its view hierarchy in time.');
}

module.exports = { dumpThroughDebugger, requestExpression, enterMainThread, loadedExpression, dlopenExpression, dumpExpression, resultNumber, assertPath };
