'use strict';
// ExtHostDebugService.getDebugAdapterTrackers forwards DAP traffic before the
// session starts. An interpreter's ProcessEvent.name may name a script, not its executable.
const path = require('node:path');
const vscode = require('vscode');
const { connect, controller, local, processName, showProcess, appleEnv } = require('./service');
const counters = require('../xcode/lib/process-metrics');

const native = new Set(['isle-rust', 'isle-cpp', 'lldb-dap', 'lldb', 'cppdbg', 'cppvsdbg']);
const remoteOptions = [
	'debugServer', 'pipeTransport', 'miDebuggerServerAddress', 'debugServerPath', 'gdbRemoteHostname', 'gdbRemotePort',
	'attachCommands', 'launchCommands', 'connect', 'listen', 'hostName', 'host', 'port', 'remoteRoot', 'remotePath',
	'serverAddress', 'remoteHost', 'remoteAddress', 'deviceId', 'destination', 'targetCreateCommands', 'processCreateCommands',
];

function eligible(session) {
	const c = session.configuration;
	if (!local() || !session.id || !['launch', 'attach'].includes(c?.request) ||
		(session.workspaceFolder && (session.workspaceFolder.uri?.scheme !== 'file' || session.workspaceFolder.uri.authority)) ||
		c.__isleLaunch || session.type === 'sweetpad-lldb' || session.type === 'rscode-xcode' ||
		c.mode === 'remote' || c.remote || remoteOptions.some(key => Array.isArray(c[key]) ? c[key].length : c[key] != null)) return false;
	return session.type !== 'lldb-dap' || c.request !== 'attach' || !appleEnv() ||
		!require('../xcode/debug-provider').simulatorAttach(appleEnv(), session);
}

function processId(session, event) {
	const c = session.configuration;
	const body = event.body;
	// Microsoft's Java debugger sends ProcessIdNotification. A terminal's shellProcessId is never the target.
	if (event.event === 'processid' && session.type === 'java' && c.request === 'launch' && body?.isLocalProcess !== false) {
		return body?.processId;
	}
	if (event.event !== 'process') return;
	// Some native adapters omit the optional flag. Require a verified local launch binary in that case.
	if (body?.isLocalProcess === true || (body?.isLocalProcess === undefined && native.has(session.type) &&
		c.request === 'launch' && typeof c.program === 'string' && path.isAbsolute(c.program))) return body?.systemProcessId;
}

async function resolveTarget(session, pid, signal) {
	const { program, mainClass } = session.configuration;
	if (native.has(session.type) && typeof program === 'string' && path.isAbsolute(program)) {
		const started = await counters.identify({ pid, program }, signal);
		if (started) return { pid, program, started, platform: 'macOS' };
		return;
	}
	const target = await counters.describe(pid, signal);
	if (!target) return;
	if (session.type === 'java' || session.type === 'kotlin') {
		if (!/^(java|javaw)$/.test(path.basename(target.program))) return;
		if (typeof mainClass === 'string' && /^[\p{L}_$][\p{L}\p{N}._$]*$/u.test(mainClass)) target.label = mainClass.split('.').at(-1);
	} else if (typeof program === 'string' && path.isAbsolute(program) && /\.(pyw?|[cm]?[jt]s|rb|php|dart|dll)$/i.test(program)) {
		target.label = processName(program);
	}
	return target;
}

function track(env) {
	connect(env, 'process');
	const running = new Map();
	function createDebugAdapterTracker(session) {
		const { id } = session;
		running.get(id)?.stop();
		if (!eligible(session)) return;
		let lookup, current, jvm;
		const active = () => running.get(id)?.stop === stop;
		function reset() {
			lookup?.abort();
			jvm?.abort();
			lookup = jvm = current = undefined;
			env.metrics?.ended(id);
		}
		function stop() {
			if (!active()) return;
			running.delete(id);
			reset();
		}
		function follow(pid) {
			if (!active() || !counters.validPid(pid) || pid === current || !local()) return;
			if (current) reset();
			jvm?.abort();
			current = pid;
			const token = lookup = new AbortController();
			void resolveTarget(session, pid, token.signal).catch(() => undefined).then(target => {
				if (token.signal.aborted || !active() || !local()) return;
				if (target) controller(env).launched(session, { ...target, processOnly: true });
				else current = undefined;
			});
		}
		running.set(id, { session, stop });
		return {
			onWillReceiveMessage(request) {
				if (!active() || request.type !== 'request') return;
				if (request.command === 'disconnect' || request.command === 'terminate') return stop();
				if (request.command === 'restart') reset();
				if (!jvm && session.type === 'kotlin' && session.configuration.request === 'launch' && local() &&
					(request.command === 'initialize' || request.command === 'launch' || request.command === 'restart')) {
					jvm = require('./kotlin-process').watch(session.configuration.mainClass);
				}
			},
			onDidSendMessage(event) {
				if (!active()) return;
				if (event.type === 'response' && (event.command === 'launch' || event.command === 'restart')) {
					if (event.success === false) return reset();
					if (jvm && !current && local()) {
						const token = jvm;
						void token.resolve().then(pid => {
							if (token !== jvm || current) return;
							jvm = undefined;
							follow(pid);
						});
					}
					return;
				}
				if (event.type !== 'event') return;
				if (event.event === 'exited' || (event.event === 'terminated' && event.body?.restart)) return reset();
				if (event.event === 'terminated') return stop();
				if (event.event !== 'process' && !(session.type === 'java' && event.event === 'processid')) return;
				const pid = processId(session, event);
				if (!counters.validPid(pid)) return reset();
				follow(pid);
			},
			onWillStopSession: stop, onExit: stop, onError: stop,
		};
	}
	env.context.subscriptions.push(
		vscode.debug.registerDebugAdapterTrackerFactory('*', { createDebugAdapterTracker }),
		vscode.debug.onDidTerminateDebugSession(session => {
			const entry = running.get(session.id);
			if (entry?.session === session) entry.stop();
		}),
		{ dispose() { for (const entry of running.values()) entry.stop(); } },
	);
}

async function pick(env) {
	if (!local()) return;
	const controller = new AbortController();
	env.running.add(controller);
	const { signal } = controller;
	try {
		const processes = await counters.listProcesses(signal);
		if (signal.aborted || !local()) return;
		if (!processes.length) return vscode.window.showInformationMessage('No local processes are available to monitor.');
		const items = processes.map(target => ({
			label: processName(target.program), description: 'PID ' + target.pid, target,
		})).sort((a, b) => a.label.localeCompare(b.label) || a.target.pid - b.target.pid);
		const item = await vscode.window.showQuickPick(items, {
			title: 'Monitor Running Process', placeHolder: 'Choose a local process by name or PID', matchOnDescription: true,
		});
		if (!item || signal.aborted || !local()) return;
		const started = await counters.identify(item.target, signal);
		if (!local() || signal.aborted) return;
		if (!started || started !== item.target.started) {
			return vscode.window.showErrorMessage('The selected process changed or exited. Choose the running process again.');
		}
		await showProcess(env, { ...item.target, processOnly: true });
	} catch {
		if (!signal.aborted && local()) void vscode.window.showErrorMessage('Could not monitor local processes.');
	} finally {
		env.running.delete(controller);
	}
}

module.exports = { track, pick };
