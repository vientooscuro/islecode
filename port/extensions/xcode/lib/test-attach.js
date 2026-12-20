'use strict';
const path = require('node:path');

function isMacHost(body, program) {
	if (body?.isLocalProcess === false || (body?.startMethod && body.startMethod !== 'attach') ||
		!Number.isSafeInteger(body?.systemProcessId) || body.systemProcessId < 2 || typeof body.name !== 'string') return false;
	// LLDB may resolve Darwin's /var and /tmp symlinks in the process event.
	const normalize = value => path.normalize(value).replace(/^\/private\/(var|tmp)\//, '/$1/');
	return path.isAbsolute(body.name) && normalize(body.name) === normalize(program);
}

// startDebugging resolves after attach, but xcodebuild must launch the host before attach can finish. For a fast
// test runner, wait for lldb-dap to prepare its target, not just for the extension host to send the request.
async function attach({ debug, folder, config, signal, timeoutMs = 30_000, waitForProcess = false }) {
	signal.throwIfAborted();
	let session, sent, attached, confirmed = !waitForProcess, failure, stopped, closing, settled, expiry;
	let ready, reject;
	const waiting = new Promise((resolve, fail) => { ready = resolve; reject = fail; });
	const fail = reason => {
		failure ??= new Error(reason);
		reject(failure);
	};
	const tracker = debug.registerDebugAdapterTrackerFactory('lldb-dap', {
		createDebugAdapterTracker(candidate) {
			if (session || candidate.type !== 'lldb-dap' || candidate.name !== config.name ||
				candidate.configuration.request !== 'attach' || candidate.configuration.program !== config.program) return undefined;
			if (stopped) {
				clearTimeout(expiry);
				tracker.dispose();
				void debug.stopDebugging(candidate).catch(() => {});
				return undefined;
			}
			session = candidate;
			return {
				onWillReceiveMessage(message) {
					if (message.type === 'request' && message.command === 'attach') {
						sent = true;
					}
				},
				onDidSendMessage(message) {
					// A native host can run its entire suite during LLDB target setup.
					const marker = waitForProcess ? 'Waiting to attach to ' : 'Running preRunCommands:';
					if (sent && message.event === 'output' && message.body?.output?.includes(marker)) ready();
					if (waitForProcess && sent && message.event === 'process') {
						if (isMacHost(message.body, config.program)) confirmed = true;
						else fail('LLDB did not attach to the expected Mac test host.');
					}
					if (message.type === 'response' && message.command === 'attach') {
						if (message.success) attached = true;
						else fail(message.message || 'LLDB could not attach to the test host.');
					}
				},
				onExit() {
					session = undefined;
					if (!attached || !confirmed) fail('The test host or LLDB exited before LLDB attached.');
				},
			};
		},
	});
	const cancel = () => fail('Cancelled');
	const timer = setTimeout(() => fail('LLDB did not get ready to debug the tests in time. No tests were launched.'), timeoutMs);
	signal.addEventListener('abort', cancel, { once: true });
	function stop() {
		if (stopped) return closing;
		stopped = true;
		if (!session && !settled) {
			// Cancellation can precede adapter creation. Catch a late start, but retain no unbounded listener.
			expiry = setTimeout(() => tracker.dispose(), timeoutMs).unref();
			return;
		}
		tracker.dispose();
		if (session) closing = debug.stopDebugging(session).catch(() => {});
		return closing;
	}
	try {
		void debug.startDebugging(folder, config).then(ok => {
			if (!ok) fail('LLDB could not start a test debug session.');
		}, error => fail(error.message)).finally(() => {
			settled = true;
			if (expiry) {
				clearTimeout(expiry);
				tracker.dispose();
			}
		});
		await waiting;
		signal.throwIfAborted();
		if (failure) throw failure;
		return {
			check() {
				if (failure) throw failure;
				if (!attached || !confirmed) throw new Error('The test run ended before LLDB attached to the test host.');
			},
			stop,
		};
	} catch (error) {
		await stop();
		throw error;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener('abort', cancel);
	}
}

module.exports = { attach };
