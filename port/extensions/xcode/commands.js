'use strict';
const { openArgs } = require('./lib/xcode-version');
const vscode = require('vscode');
const sweetpad = require('./lib/sweetpad');
const { DEBUG_TYPE } = require('./lib/debug');
const ui = require('./ui');

async function delegate(key, { trusted = true, destination, scheme, current, beforeExecute } = {}) {
	if (trusted && !(await ui.requireTrust())) {
		return;
	}
	const id = sweetpad.COMMANDS[key];
	const result = await sweetpad.plan({
		extension: vscode.extensions.getExtension(sweetpad.EXTENSION_ID),
		id,
		has: async command => (await vscode.commands.getCommands(true)).includes(command),
	});
	if (current && !current()) return;
	if (!result.ok) {
		const show = 'Show SweetPad';
		if ((await vscode.window.showWarningMessage(sweetpad.message(result.reason), show)) === show) {
			await vscode.commands.executeCommand('workbench.extensions.search', `@id:${sweetpad.EXTENSION_ID}`);
		}
		return;
	}
	beforeExecute?.();
	if (scheme) {
		await vscode.commands.executeCommand(id, { scheme });
		return true;
	}
	if (destination) {
		// SweetPad's tree-item command accepts a destination with the same prefixed ID as its own picker.
		const prefix = destination.type === 'visionOSSimulator' ? 'visionsimulator' : destination.type.toLowerCase();
		const value = destination.type === 'generic' ? destination : { ...destination, id: prefix + '-' + destination.id };
		await vscode.commands.executeCommand(id, { destination: value });
		return true;
	}
	return vscode.commands.executeCommand(id);
}

// SweetPad resolves the destination after dispatch. Stop can arrive before it registers the task.
async function runDevice(env, scheme, current, signal, onLaunch) {
	if (env.deviceRunPending) throw new Error('Another device launch is in progress.');
	env.deviceRunPending = true;
	let execution, listener, failure;
	const cancel = () => execution?.terminate();
	function beforeExecute() {
		// SweetPad would terminate any previous task with this lock, including an unrelated build.
		if (vscode.tasks.taskExecutions.some(item => item.task.definition.lockId === 'sweetpad.build')) {
			throw new Error('Another SweetPad build is running. Stop it or wait for it to finish.');
		}
		listener = vscode.tasks.onDidStartTask(event => {
			const { task } = event.execution;
			if (execution || task.name !== 'Launch' || task.source !== 'sweetpad' || task.definition.lockId !== 'sweetpad.build' || task.definition.metadata?.scheme !== scheme) return;
			execution = event.execution;
			try {
				if (signal.aborted || !current()) return cancel();
				onLaunch?.();
			} catch (error) {
				failure = error;
				cancel();
			}
		});
		signal.addEventListener('abort', cancel, { once: true });
	}
	try {
		await delegate('run', { scheme, current, beforeExecute });
	} catch (error) {
		signal.throwIfAborted();
		throw failure ?? error;
	} finally {
		env.deviceRunPending = false;
		listener?.dispose();
		signal.removeEventListener('abort', cancel);
	}
	if (failure) throw failure;
}

// The workbench owns Run and Debug: both are debug sessions, so Stop and Restart have one owner.
async function launchProject(command) {
	if (await ui.requireTrust()) {
		return vscode.commands.executeCommand(command, { type: DEBUG_TYPE });
	}
}

const run = () => launchProject('rscode.project.run');
const debug = () => launchProject('rscode.project.debug');

async function buildAction(env, action, signal) {
	try {
		return await require('./build').perform(env, action, { signal });
	} catch (error) {
		if (!signal?.aborted && error.name !== 'AbortError') vscode.window.showErrorMessage('Xcode: ' + error.message);
	}
}

// Build pressed again is Restart: the previous one is aborted and drained before the next starts.
function build(env) {
	const previous = env.building;
	previous?.controller.abort();
	// Stop reaches a build still waiting for the previous one.
	const controller = new AbortController();
	const current = env.building = { controller };
	const launches = env.launches ??= new Set();
	launches.add(controller);
	const building = value => vscode.commands.executeCommand('setContext', 'rscode.xcode.building', value);
	if (!previous) void building(true);
	return current.done = (async () => {
		try {
			await previous?.done;
			if (!controller.signal.aborted) await buildAction(env, 'build', controller.signal);
		} finally {
			launches.delete(controller);
			if (env.building === current) {
				env.building = undefined;
				await building(false);
			}
		}
	})();
}

const clean = env => buildAction(env, 'clean');

/** For the workbench's Clean Build Folder, which found the projects; it goes on only after `true`. */
async function cleanBuildFolder(env, paths) {
	try {
		return await require('./build').cleanFolder(env, paths);
	} catch (error) {
		if (error.name !== 'AbortError') vscode.window.showErrorMessage('Xcode: ' + error.message);
		return false;
	}
}

// Builds, Run and Debug preparations and runs; test runs, exports and other tools have their own cancel.
function cancel(env) {
	env.launches?.forEach(controller => controller.abort());
}

// The workbench stops its sessions and tasks; with nothing of ours there, the stop is SweetPad's.
async function stop(env) {
	// The workbench's Stop must not come back through here.
	if (env.stopping) return;
	const ours = env.launches?.size || vscode.debug.activeDebugSession;
	env.stopping = true;
	try {
		await vscode.commands.executeCommand('rscode.project.stop');
		// Also what the workbench does not count as a start of its own, such as F5 still building.
		cancel(env);
	} finally {
		env.stopping = false;
	}
	if (!ours) return delegate('stop', { trusted: false });
}

async function pickCommand(env, task) {
	if (!await ui.requireTrust() || !env.container) return;
	env.activePicker?.abort();
	const controller = env.activePicker = new AbortController();
	const current = require('./lib/picker').stillCurrent(env, controller.signal);
	env.running.add(controller);
	try {
		return await task(controller.signal);
	} catch (error) {
		if (current() && error.name !== 'AbortError') vscode.window.showErrorMessage('Xcode: ' + error.message);
	} finally {
		env.running.delete(controller);
		if (env.activePicker === controller) env.activePicker = undefined;
	}
}

function applyScheme(scheme, current) {
	const pinned = vscode.workspace.getConfiguration('sweetpad.build').get('scheme');
	if (pinned === scheme || (!pinned && !vscode.extensions.getExtension(sweetpad.EXTENSION_ID))) return current();
	return delegate('chooseScheme', { trusted: false, scheme, current });
}

const chooseScheme = env => pickCommand(env, signal => ui.selectScheme(env, applyScheme, signal));

function applyDestination(destination, current) {
	const pinned = vscode.workspace.getConfiguration('sweetpad.build').get('destination');
	if (!pinned && !vscode.extensions.getExtension(sweetpad.EXTENSION_ID)) return current();
	return delegate('chooseDestination', { trusted: false, destination, current });
}

const chooseDestination = env => pickCommand(env, signal => ui.selectDestination(env, applyDestination, applyScheme, signal));

// Xcode Tests when its controller is on; SweetPad's own test command otherwise.
async function test(env) {
	if (env.tests) {
		return (await ui.requireTrust()) ? env.tests.runAll() : undefined;
	}
	return delegate('test');
}

async function open(env, file, args) {
	const result = await ui.runner(env).capture(file, args, {});
	if (result.code !== 0) {
		vscode.window.showErrorMessage(`${file} failed: ${result.stderr.trim()}`);
	}
}

async function openInXcode(env) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const active = vscode.window.activeTextEditor?.document.uri;
	const target = active?.scheme === 'file' ? active.fsPath : env.container?.path;
	if (target) {
		await open(env, 'open', openArgs('Xcode', target));
	}
}

const openSimulator = env => open(env, 'open', openArgs('Simulator'));

async function pairDevice(env) {
	return require('./device-commands').pair(env);
}

async function profileInstruments(env) {
	return require('./device-commands').profile(env);
}

module.exports = { run, runDevice, build, stop, cancel, clean, cleanBuildFolder, debug, test, chooseScheme, chooseDestination, applyScheme, applyDestination, openInXcode, openSimulator, pairDevice, profileInstruments };
