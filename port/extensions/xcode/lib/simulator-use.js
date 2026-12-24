'use strict';
// Even -enumerate-tests can restart SpringBoard. Keep discovery exclusive with launches on
// that destination, without changing which running apps can coexist (Preview and F5).
const { normalizeDestination } = require('./selection');

function simulatorId(destination) {
	const value = normalizeDestination(destination);
	return value?.type.endsWith('Simulator') ? value.id.toUpperCase() : undefined;
}

// Cover the interval before resolveSelection finishes xcodebuild -list or opens a picker.
function preferredSimulator(env, override) {
	const configured = override ?? require('vscode').workspace.getConfiguration('sweetpad.build').get('destination');
	return simulatorId(normalizeDestination(configured) ?? env.context.workspaceState?.get('rscode.xcode.destination'));
}

function busy(env, id) {
	return id && (env.simulatorUsers?.has(id) || env.runSimulators?.has(id) || [...(env.simulators ?? [])].some(app => app.udid.toUpperCase() === id));
}

function hold(env, initial) {
	const users = env.simulatorUsers ??= new Map();
	let id;
	const select = next => {
		if (next === id) return;
		if (id) {
			const left = users.get(id) - 1;
			if (left) users.set(id, left);
			else {
				users.delete(id);
				env.tests?.simulatorIdle(id);
			}
		}
		id = next;
		if (id) users.set(id, (users.get(id) ?? 0) + 1);
	};
	select(initial);
	return {
		select,
		async ready(signal) {
			signal.throwIfAborted();
			const discovery = env.simulatorDiscovery?.get(id);
			if (!discovery) return;
			// The launch waits for it now.
			void discovery.background?.raise();
			// Aborting xcodebuild can leave its simulator work in flight. Drain the current
			// command normally, even when the user requests Run during build-for-testing.
			const cancel = Promise.withResolvers();
			signal.addEventListener('abort', cancel.resolve, { once: true });
			try {
				await Promise.race([discovery.done, cancel.promise]);
				signal.throwIfAborted();
			} finally {
				signal.removeEventListener('abort', cancel.resolve);
			}
		},
		dispose: () => select(undefined),
	};
}

// Claim the slot synchronously with the last check before spawning a child. Keep it
// until that child exits, including on controller disposal or user cancellation.
async function discover(env, id, run, defer, background) {
	if (!id) return run();
	const active = env.simulatorDiscovery ??= new Map();
	if (busy(env, id) || active.has(id)) return defer(id);
	const done = Promise.withResolvers();
	active.set(id, { done: done.promise, background });
	try {
		return await run();
	} finally {
		active.delete(id);
		done.resolve();
		if (!busy(env, id)) env.tests?.simulatorIdle(id);
	}
}

module.exports = { simulatorId, preferredSimulator, hold, busy, discover };
