'use strict';
// Debug with Simulator Camera goes through the Xcode extension's own Debug, which offers no launch-environment hook.
// Its simulator launch inherits the extension host's process.env (rscode.xcode lib/exec.js `run` spawns with
// `env ?? process.env`, and lib/debug.js spreads process.env under the scheme's diagnostics), so the SIMCTL_CHILD_
// variables are put there for as long as one Debug takes to start, then restored. Only `simctl launch` reads them.
let queue = Promise.resolve();

/** Why the Xcode extension's diagnostics would keep the library out, or undefined. */
function conflict(diagnostics) {
	if (diagnostics?.mainThreadChecker === true) {
		return 'The Main Thread Checker (rscode.xcode.diagnostics.mainThreadChecker) loads its own library in place of the simulator camera. Turn it off to debug with the simulator camera.';
	}
	const environment = diagnostics?.environment;
	if (environment && typeof environment === 'object' && 'DYLD_INSERT_LIBRARIES' in environment) {
		return 'rscode.xcode.diagnostics.environment sets DYLD_INSERT_LIBRARIES, which replaces the simulator camera library. Remove it to debug with the simulator camera.';
	}
	return undefined;
}

/** Runs `task` with `variables` set in `target`, one task at a time, and restores the previous values after it. */
function withEnvironment(target, variables, task) {
	const run = queue.then(async () => {
		const previous = Object.fromEntries(Object.keys(variables).map(name => [name, Object.prototype.hasOwnProperty.call(target, name) ? target[name] : undefined]));
		Object.assign(target, variables);
		try {
			return await task();
		} finally {
			for (const [name, value] of Object.entries(previous)) {
				if (value === undefined) delete target[name];
				else target[name] = value;
			}
		}
	});
	queue = run.catch(() => {});
	return run;
}

module.exports = { conflict, withEnvironment };
