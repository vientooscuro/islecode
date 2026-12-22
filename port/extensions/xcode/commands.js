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

async function run(env) {
	if (await ui.requireTrust()) {
		return require('./run').run(env, () => delegate('run', { trusted: false }));
	}
}

async function buildAction(env, action) {
	try {
		return await require('./build').perform(env, action);
	} catch (error) {
		if (error.name !== 'AbortError') vscode.window.showErrorMessage('Xcode: ' + error.message);
	}
}

const build = env => buildAction(env, 'build');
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

// When the console owns Run, leave unrelated builds, debug preparations and SweetPad sessions alone.
const stop = env => {
	const runs = env.runSignals;
	for (const controller of env.running) {
		if (!runs?.size || runs.has(controller.signal)) {
			controller.abort();
		}
	}
	if (!runs?.size) {
		return delegate('stop', { trusted: false });
	}
};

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

async function debug(env) {
	if (!(await ui.requireTrust())) {
		return;
	}
	return vscode.debug.startDebugging(vscode.workspace.workspaceFolders?.[0], { type: DEBUG_TYPE, request: 'launch', name: 'Xcode: Run and Debug' });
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

module.exports = { run, runDevice, build, stop, clean, cleanBuildFolder, debug, test, chooseScheme, chooseDestination, applyScheme, applyDestination, openInXcode, openSimulator, pairDevice, profileInstruments };
