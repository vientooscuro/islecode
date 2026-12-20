'use strict';
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fileURLToPath } = require('node:url');
const vscode = require('vscode');
const ui = require('../ui');
const { validDevice } = require('./iphone-metrics');

const local = () => vscode.workspace.isTrusted && !vscode.env?.remoteName;
const validPid = pid => Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;

function controller(env) {
	if (!env.metrics) {
		env.metrics = require('./metrics-controller').register(env);
		env.context.subscriptions.push(env.metrics);
	}
	return env.metrics;
}

function iphoneApplications(text) {
	const result = [];
	for (const row of JSON.parse(text).result?.runningProcesses ?? []) {
		if (!validPid(row.processIdentifier) || typeof row.executable !== 'string') continue;
		try {
			const program = fileURLToPath(row.executable);
			if (/^\/(?:private\/)?var\/containers\/Bundle\/Application\/[^/]+\/[^/]+\.app\/[^/\0]+$/.test(program)) {
				result.push({ program, pid: row.processIdentifier, platform: 'iPhone' });
			}
		} catch {}
	}
	return result;
}

async function iphoneProcesses(env, device, signal, pid) {
	if (!validDevice(device) || (pid !== undefined && !validPid(pid))) return [];
	const filter = pid ? ['--filter', 'processIdentifier == ' + pid] : [];
	const result = await ui.runner(env, signal).capture('xcrun', [
		'devicectl', 'device', 'info', 'processes', '--device', device, ...filter,
		'--quiet', '--timeout', '10', '--json-output', '-',
	]);
	if (result.code !== 0) throw new Error('Cannot read the running iPhone apps. Check the connection in Xcode.');
	return iphoneApplications(result.stdout).filter(row => !pid || row.pid === pid).map(row => ({ ...row, device }));
}

function macApplications(text) {
	const result = [];
	for (const line of text.split('\n')) {
		const match = /^\s*(\d+)\s+(\/.+\.app\/Contents\/MacOS\/[^/\0]+)$/.exec(line);
		if (match && validPid(+match[1])) result.push({ pid: +match[1], program: match[2], platform: 'macOS' });
	}
	return result;
}

async function runningApps(env, signal) {
	const listed = await require('../device-commands').listDevices(ui.runner(env, signal), signal).catch(() => ({}));
	const devices = (listed.devices ?? []).filter(d => d.platform === 'iOS' && validDevice(d.udid) && require('./devices').readiness(d).ready);
	signal.throwIfAborted();
	const choice = await vscode.window.showQuickPick([
		{ label: '$(device-desktop) My Mac', description: 'macOS' },
		...devices.map(d => ({ label: '$(device-mobile) ' + d.name, description: d.model + ' · iOS ' + d.osVersion, device: d.udid })),
	], { title: 'Monitor Running App', placeHolder: 'Choose a device' });
	if (!choice || signal.aborted) return;
	if (choice.device) return iphoneProcesses(env, choice.device, signal);
	const result = await ui.runner(env, signal).capture('/bin/ps', ['-ww', '-U', String(process.getuid()), '-o', 'pid=,comm=']);
	if (result.code !== 0) throw new Error('Could not list running Mac apps.');
	return macApplications(result.stdout);
}

async function monitor(env) {
	if (!local()) return;
	try {
		const apps = await ui.withProgress(env, 'Xcode: Find Running Apps', signal => runningApps(env, signal));
		if (!apps) return;
		if (!apps.length) throw new Error('No running apps found. Launch the app and try again.');
		const items = apps.map(target => ({ label: path.basename(target.program), description: 'PID ' + target.pid, target }))
			.sort((a,b) => a.label.localeCompare(b.label));
		const item = await vscode.window.showQuickPick(items, { title: 'Monitor Running App', placeHolder: 'Choose an application' });
		if (!item || !local()) return;
		if (item.target.platform === 'macOS') {
			const info = await ui.runner(env).capture('xcrun', ['vtool', '-show-build', item.target.program]).catch(() => undefined);
			if (info?.code === 0 && /\bplatform\s+MACCATALYST\b/.test(info.stdout)) item.target.platform = 'macCatalyst';
		}
		if (!local()) return;
		controller(env).monitor(item.target);
		await vscode.commands.executeCommand('workbench.view.debug');
		await vscode.commands.executeCommand('rscode.xcode.process.focus');
	} catch (error) {
		if (error.name !== 'AbortError') void vscode.window.showErrorMessage('Xcode: ' + error.message);
	}
}

// Only a launch prepared here can claim a DAP process event. A device PID is never a Mac PID.
function trackLaunch(env, config, platform, device) {
	if (!local() || !vscode.window.registerWebviewViewProvider || !vscode.debug.registerDebugAdapterTrackerFactory) return;
	if (platform === 'iPhone' && !validDevice(device)) return;
	if (!env.launchMetrics) {
		const pending = new Map();
		const running = new Map();
		env.launchMetrics = pending;
		const factory = {
			createDebugAdapterTracker(session) {
				const c = session.configuration;
				const entry = pending.get(c?.__isleLaunch);
				if (!entry || !local() || !session.id || session.type !== entry.type || c.request !== 'launch'
					|| (session.workspaceFolder && session.workspaceFolder.uri?.scheme !== 'file')) return;
				if (entry.device ? c.destination !== entry.device || c.scheme !== entry.scheme
					: c.program !== entry.program || c.gdbRemotePort || c.gdbRemoteHostname || c.attachCommands || c.launchCommands) return;
				clearTimeout(entry.timeout);
				pending.delete(c.__isleLaunch);
				let lookup, current;
				const stop = () => {
					if (running.get(session.id) !== stop) return;
					lookup?.abort();
					running.delete(session.id);
					env.metrics?.ended(session.id);
				};
				running.get(session.id)?.();
				running.set(session.id, stop);
				return {
					onDidSendMessage(event) {
						if (event.type !== 'event' || running.get(session.id) !== stop) return;
						if (event.event === 'terminated') return stop();
						if (event.event === 'exited') {
							lookup?.abort();
							current = undefined;
							env.metrics?.ended(session.id);
							return;
						}
						const pid = event.body?.systemProcessId;
						if (!local() || event.event !== 'process' || !validPid(pid) || pid === current) return;
						if (!entry.device && event.body.isLocalProcess === false) return;
						if (current) env.metrics?.ended(session.id);
						current = pid;
						lookup?.abort();
						const token = lookup = new AbortController();
						const accept = target => {
							if (target && local() && !token.signal.aborted) controller(env).launched(session, target);
						};
						if (entry.device) {
							void iphoneProcesses(env, entry.device, token.signal, pid).then(rows => accept(rows[0]), () => {});
						} else {
							accept({ pid, platform: entry.platform, program: entry.program });
						}
					},
					onWillStopSession: stop, onExit: stop, onError: stop,
				};
			},
		};
		env.context.subscriptions.push(
			vscode.debug.registerDebugAdapterTrackerFactory('lldb-dap', factory),
			vscode.debug.registerDebugAdapterTrackerFactory('sweetpad-lldb', factory),
			vscode.debug.onDidTerminateDebugSession(session => running.get(session.id)?.()),
			{ dispose() {
				for (const stop of running.values()) stop();
				for (const item of pending.values()) clearTimeout(item.timeout);
				pending.clear();
			} },
		);
	}
	const key = config.__isleLaunch = randomUUID();
	const timeout = setTimeout(() => env.launchMetrics.delete(key), 120000);
	timeout.unref?.();
	env.launchMetrics.set(key, { platform, device, type: config.type, program: config.program, scheme: config.scheme, timeout });
}

module.exports = { trackLaunch, monitor, controller, iphoneApplications, macApplications };
