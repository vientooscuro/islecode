'use strict';
// Simulator Camera: runs or debugs the selected app on an iOS simulator with a camera that plays a video file. The
// library in kit/ is built on this Mac and injected at launch (DYLD_INSERT_LIBRARIES through simctl); the app itself
// is not changed. The status bar item shows what the camera plays and opens its controls.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const settingsLib = require('./lib/settings');
const launch = require('./lib/launch');
const control = require('./lib/control');
const { ensureKit } = require('./lib/kit-build');
const { CameraRun } = require('./lib/camera-run');
const debugEnv = require('./lib/debug-env');

const SECTION = 'rscode.simCamera';
const ACTIVE = 'rscode.simCamera.active';
const XCODE_DEBUG_TYPE = 'rscode-xcode';

let active;
let statusItem;
let output;

function folder() {
	return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function currentSettings() {
	const config = vscode.workspace.getConfiguration(SECTION);
	return settingsLib.read(name => config.get(name), folder());
}

async function xcodeApi() {
	const extension = vscode.extensions.getExtension('rscode.xcode');
	const api = extension ? await extension.activate() : undefined;
	if (!api?.selection || !api.runner) {
		throw new Error('Simulator Camera needs the Xcode extension (rscode.xcode).');
	}
	return api;
}

function showStatus() {
	if (!active) {
		statusItem.hide();
		void vscode.commands.executeCommand('setContext', ACTIVE, false);
		return;
	}
	const name = active.state.video ? path.basename(active.state.video) : 'No Video';
	statusItem.text = `${active.state.paused ? '$(debug-pause)' : '$(device-camera-video)'} ${name}`;
	statusItem.tooltip = `Simulator Camera${active.kind === 'debug' ? ' (Debug)' : ''}: ${active.state.video}${active.state.paused ? ' (Paused)' : ''}\nClick for the camera controls.`;
	statusItem.show();
	void vscode.commands.executeCommand('setContext', ACTIVE, true);
}

function setActive(next) {
	active = next;
	showStatus();
}

function report(error) {
	if (error?.message === 'Cancelled') return;
	void vscode.window.showErrorMessage(`Simulator Camera: ${error?.message ?? error}`);
}

async function kit(context, api, signal) {
	const runner = api.runner(signal);
	return ensureKit({ kitDir: path.join(context.extensionPath, 'kit'), storageDir: context.globalStorageUri.fsPath, run: (file, args, options) => runner.capture(file, args, options), signal });
}

async function run(context) {
	const api = await xcodeApi();
	if (!(await api.requireTrust())) return;
	await active?.stop();
	const camera = new CameraRun({
		api,
		kitDir: path.join(context.extensionPath, 'kit'),
		storageDir: context.globalStorageUri.fsPath,
		settings: currentSettings(),
		appendLine: line => output.appendLine(line),
	});
	camera.kind = 'run';
	output.clear();
	output.show(true);
	await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Run with Simulator Camera', cancellable: true }, async (progress, token) => {
		token.onCancellationRequested(() => void camera.stop());
		camera.on('status', message => progress.report({ message }));
		await camera.start();
	});
	setActive(camera);
	camera.once('ended', () => {
		if (active === camera) setActive(undefined);
	});
}

/** A Debug session of the Xcode extension, launched while the camera variables were in the environment. */
class DebugCamera {
	constructor({ state, controlDir, controlPath }) {
		this.kind = 'debug';
		this.state = state;
		this.controlDir = controlDir;
		this.controlPath = controlPath;
		this.session = undefined;
	}

	async update(changes) {
		this.state = { ...this.state, ...changes };
		if (this.controlDir) await control.write(this.controlPath, this.state);
	}

	restartVideo() {
		return this.update({ restart: (this.state.restart ?? 0) + 1 });
	}

	async stop() {
		if (this.session) await vscode.debug.stopDebugging(this.session);
		await this.cleanup();
	}

	async cleanup() {
		const dir = this.controlDir;
		this.controlDir = undefined;
		if (dir) await fs.promises.rm(dir, { recursive: true, force: true });
	}
}

async function debug(context) {
	const api = await xcodeApi();
	if (!(await api.requireTrust())) return;
	const settings = currentSettings();
	const problem = settingsLib.videoProblem(settings.video, fs.existsSync);
	if (problem) throw new Error(problem);
	const selection = await api.selection({ ask: true });
	if (!selection) return;
	launch.destinationId(selection.destination);
	const diagnostics = vscode.workspace.getConfiguration('rscode.xcode.diagnostics');
	const conflict = debugEnv.conflict({ mainThreadChecker: diagnostics.get('mainThreadChecker'), environment: diagnostics.get('environment') });
	if (conflict) throw new Error(conflict);
	await active?.stop();
	const dylib = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Preparing the camera library' }, () => kit(context, api));
	const controlDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rssc-'));
	await fs.promises.chmod(controlDir, 0o700);
	const camera = new DebugCamera({ state: { ...settings, paused: false, restart: 0 }, controlDir, controlPath: path.join(controlDir, 'control.json') });
	await control.write(camera.controlPath, camera.state);
	const variables = launch.simctlEnvironment(launch.cameraEnvironment({ dylib, settings, controlPath: camera.controlPath }));
	const listening = vscode.debug.onDidStartDebugSession(session => {
		if (!camera.session && session.type === 'lldb-dap' && (api.isSimulatorDebugSession?.(session) ?? true)) camera.session = session;
	});
	let started = false;
	try {
		started = await debugEnv.withEnvironment(process.env, variables, () => vscode.debug.startDebugging(vscode.workspace.workspaceFolders?.[0], { type: XCODE_DEBUG_TYPE, request: 'launch', name: 'Xcode: Run and Debug' }));
	} finally {
		listening.dispose();
	}
	if (!started || !camera.session) {
		await camera.cleanup();
		return;
	}
	setActive(camera);
	const ended = vscode.debug.onDidTerminateDebugSession(session => {
		if (session.id !== camera.session.id) return;
		ended.dispose();
		void camera.cleanup();
		if (active === camera) setActive(undefined);
	});
	context.subscriptions.push(ended);
}

async function chooseVideo() {
	const picked = await vscode.window.showOpenDialog({
		title: 'Choose a Video for the Simulator Camera',
		canSelectMany: false,
		filters: { Videos: settingsLib.VIDEO_EXTENSIONS },
		defaultUri: active?.state.video ? vscode.Uri.file(path.dirname(active.state.video)) : undefined,
	});
	const file = picked?.[0]?.fsPath;
	if (!file) return;
	if (active) {
		await active.update({ video: file });
		showStatus();
	} else {
		await vscode.workspace.getConfiguration(SECTION).update('video', file, vscode.ConfigurationTarget.Workspace);
	}
}

async function controls() {
	if (!active) {
		const run = 'Run with Simulator Camera';
		const choice = await vscode.window.showInformationMessage('No app runs with the simulator camera.', run);
		if (choice === run) await vscode.commands.executeCommand('rscode.simCamera.run');
		return;
	}
	const { state } = active;
	const items = [
		{ label: '$(file-media) Choose Video...', action: () => chooseVideo() },
		{ label: state.paused ? '$(debug-start) Resume' : '$(debug-pause) Pause', action: () => active.update({ paused: !state.paused }) },
		{ label: '$(debug-restart) Play from Start', action: () => active.restartVideo() },
		{ label: state.loop ? '$(sync-ignored) Turn Loop Off' : '$(sync) Turn Loop On', action: () => active.update({ loop: !state.loop }) },
		{ label: state.mirror ? 'Turn Mirroring Off' : 'Turn Mirroring On', action: () => active.update({ mirror: !state.mirror }) },
		{ label: '$(debug-stop) Stop App', action: () => stop() },
	];
	const picked = await vscode.window.showQuickPick(items, { title: `Simulator Camera: ${path.basename(state.video)}` });
	if (!picked) return;
	await picked.action();
	showStatus();
}

async function stop() {
	const camera = active;
	setActive(undefined);
	await camera?.stop();
}

/** A setting changed while the camera plays: the running app follows it (rscode.simCamera.* except the paused state). */
function followSettings(event) {
	if (!active || !event.affectsConfiguration(SECTION)) return;
	const { video, loop, fps, mirror, rotation } = currentSettings();
	void active.update({ ...(video ? { video } : {}), loop, fps, mirror, rotation }).then(showStatus, report);
}

exports.activate = context => {
	output = vscode.window.createOutputChannel('Simulator Camera');
	statusItem = vscode.window.createStatusBarItem('rscode.simCamera.status', vscode.StatusBarAlignment.Left, 50);
	statusItem.name = 'Simulator Camera';
	statusItem.command = 'rscode.simCamera.controls';
	const guarded = task => async () => {
		try {
			await task();
		} catch (error) {
			report(error);
		}
	};
	context.subscriptions.push(
		output,
		statusItem,
		vscode.commands.registerCommand('rscode.simCamera.run', guarded(() => run(context))),
		vscode.commands.registerCommand('rscode.simCamera.debug', guarded(() => debug(context))),
		vscode.commands.registerCommand('rscode.simCamera.chooseVideo', guarded(chooseVideo)),
		vscode.commands.registerCommand('rscode.simCamera.controls', guarded(controls)),
		vscode.commands.registerCommand('rscode.simCamera.stop', guarded(stop)),
		vscode.workspace.onDidChangeConfiguration(followSettings),
		{ dispose: () => void active?.stop() },
	);
};

exports.deactivate = () => active?.stop();
