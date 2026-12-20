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

const devicePath = file => file.replace(/^\/private\/var\//, '/var/');

async function phoneStillRunning(env, target, signal) {
	const [app] = await iphoneProcesses(env, target.device, signal, target.pid);
	return !!app && devicePath(app.program) === devicePath(target.program);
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
	], { title: 'Monitor Running App', placeHolder: 'Choose a device by name or model', matchOnDescription: true });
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
		const item = await vscode.window.showQuickPick(items, { title: 'Monitor Running App', placeHolder: 'Choose an application by name or PID', matchOnDescription: true });
		if (!item || !local()) return;
		if (item.target.platform === 'macOS') {
			item.target.started = await require('./process-metrics').identify(item.target);
			if (!item.target.started) throw new Error('The selected Mac process is unavailable. Choose the running app again.');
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

// Confirm the installed bundle as well as the PID. A local LLDB process can have the
// same PID as an unrelated device app, and different apps can share an executable name.
async function phoneLaunch(env, entry, pid, signal) {
	const runner = ui.runner(env, signal);
	const xcode = require('./xcodebuild');
	const settings = await runner.capture('xcodebuild', xcode.settingsArgs({
		container: env.container, scheme: entry.scheme, configuration: entry.configuration,
		destination: { type: 'iOSDevice', id: entry.device },
	}), { cwd: env.root });
	signal.throwIfAborted();
	if (settings.code !== 0) return;
	const { bundleId, executable } = xcode.parseAppSettings(settings.stdout);
	if (!/^[a-z0-9.-]+$/i.test(bundleId ?? '') || !executable || /[/\0]/.test(executable)) return;
	for (const delay of [0, 250, 750]) {
		if (delay) await require('node:timers/promises').setTimeout(delay, undefined, { signal });
		signal.throwIfAborted();
		const [app] = await iphoneProcesses(env, entry.device, signal, pid).catch(() => []);
		if (!app) continue;
		if (path.basename(app.program) !== executable) return;
		const installed = await runner.capture('xcrun', [
			'devicectl', 'device', 'info', 'apps', '--device', entry.device, '--bundle-id', bundleId,
			'--quiet', '--timeout', '10', '--json-output', '-',
		]);
		if (installed.code !== 0) continue;
		const product = JSON.parse(installed.stdout).result?.apps?.find(row => row.bundleIdentifier === bundleId);
		if (!product?.url) continue;
		const expected = path.join(fileURLToPath(product.url), executable);
		return devicePath(app.program) === devicePath(expected) ? app : undefined;
	}
}

async function launchedApp(env, entry, pid, signal) {
	if (entry.device) return phoneLaunch(env, entry, pid, signal);
	const target = { pid, platform: entry.platform, program: entry.program };
	const started = await require('./process-metrics').identify(target, signal);
	if (started) return { ...target, started };
}

// Only a launch prepared here can claim a DAP process event. An adapter replacement
// during Restart retains its session ID and configuration, but gets a new tracker.
function trackLaunch(env, config, platform, device) {
	if (!local() || !vscode.window.registerWebviewViewProvider || !vscode.debug.registerDebugAdapterTrackerFactory) return;
	if (platform === 'iPhone' && !validDevice(device)) return;
	if (config.request !== 'launch' && !(config.request === 'attach' && !device && config.waitFor === true)) return;
	if (!env.launchMetrics) registerTrackers(env);
	const key = config.__isleLaunch = randomUUID();
	const timeout = setTimeout(() => env.launchMetrics.delete(key), 120000);
	timeout.unref?.();
	env.launchMetrics.set(key, {
		platform, device, type: config.type, request: config.request, program: config.program, scheme: config.scheme,
		configuration: config.configuration ?? 'Debug', timeout,
	});
}

function registerTrackers(env) {
	const pending = env.launchMetrics = new Map();
	const running = new Map();
	const factory = {
		createDebugAdapterTracker(session) {
			const c = session.configuration;
			const key = c?.__isleLaunch;
			const entry = pending.get(key);
			if (!entry || !local() || !session.id || session.type !== entry.type || c.request !== entry.request
				|| (entry.request === 'attach' && (c.waitFor !== true || c.pid != null || c.processId != null))
				|| (entry.sessionId && entry.sessionId !== session.id)
				|| (session.workspaceFolder && session.workspaceFolder.uri?.scheme !== 'file')) return;
			if (entry.device ? c.destination !== entry.device || c.scheme !== entry.scheme || (c.configuration ?? 'Debug') !== entry.configuration
				: c.program !== entry.program || c.gdbRemotePort || c.gdbRemoteHostname || c.attachCommands || c.launchCommands) return;

			running.get(session.id)?.();
			clearTimeout(entry.timeout);
			entry.sessionId = session.id;
			entry.restarting = false;
			let lookup, current;
			const reset = () => {
				lookup?.abort();
				current = undefined;
				env.metrics?.ended(session.id);
			};
			const stop = () => {
				if (running.get(session.id) !== stop) return;
				running.delete(session.id);
				reset();
				entry.timeout = setTimeout(() => pending.delete(key), 120000);
				entry.timeout.unref?.();
			};
			running.set(session.id, stop);
			return {
				onWillReceiveMessage(request) {
					if (running.get(session.id) !== stop || request.type !== 'request') return;
					if (request.command === 'terminate' || request.command === 'disconnect') {
						entry.restarting ||= request.arguments?.restart === true;
					}
				},
				onDidSendMessage(event) {
					if (event.type !== 'event' || running.get(session.id) !== stop) return;
					if (event.event === 'terminated') {
						if (!event.body?.restart) return stop();
						entry.restarting = true;
					}
					if (event.event === 'exited' || event.event === 'terminated') return reset();
					const pid = event.body?.systemProcessId;
					if (!local() || event.event !== 'process' || !validPid(pid) || pid === current) return;
					if (event.body.isLocalProcess === Boolean(entry.device)) return;
					entry.restarting = false;
					if (current) reset();
					current = pid;
					const token = lookup = new AbortController();
					void launchedApp(env, entry, pid, token.signal).catch(() => undefined).then(target => {
						if (token.signal.aborted || !local()) return;
						if (target) controller(env).launched(session, target);
						else current = undefined;
					});
				},
				onWillStopSession: stop, onExit: stop, onError: stop,
			};
		},
	};
	env.context.subscriptions.push(
		vscode.debug.registerDebugAdapterTrackerFactory('lldb-dap', factory),
		vscode.debug.registerDebugAdapterTrackerFactory('sweetpad-lldb', factory),
		vscode.debug.onDidTerminateDebugSession(session => {
			running.get(session.id)?.();
			for (const [key, entry] of pending) {
				// A replacement adapter is created after the old session termination event.
				if (entry.sessionId !== session.id || entry.restarting) continue;
				clearTimeout(entry.timeout);
				pending.delete(key);
			}
		}),
		{ dispose() {
			for (const stop of running.values()) stop();
			for (const entry of pending.values()) clearTimeout(entry.timeout);
			pending.clear();
		} },
	);
}

module.exports = { trackLaunch, monitor, controller, iphoneApplications, phoneStillRunning, macApplications };
