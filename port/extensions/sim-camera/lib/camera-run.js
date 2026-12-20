'use strict';
// One Run with Simulator Camera: builds the selected scheme through rscode.xcode's runner, installs the app on the
// simulator, and launches it with the camera library injected and its output streamed. While it runs, update()
// rewrites the control file the library polls. It does not know the vscode API: the Xcode API and the output are
// handed in.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ensureKit } = require('./kit-build');
const launch = require('./launch');
const control = require('./control');
const { videoProblem } = require('./settings');

const BOOTED = 149;
const LAUNCH_TIMEOUT_MS = 60_000;

class CameraRun extends EventEmitter {
	constructor({ api, kitDir, storageDir, settings, appendLine, exists = fs.existsSync }) {
		super();
		this.api = api;
		this.kitDir = kitDir;
		this.storageDir = storageDir;
		this.appendLine = appendLine;
		this.exists = exists;
		this.controller = new AbortController();
		this.state = { ...settings, paused: false, restart: 0 };
		this.phase = 'idle';
	}

	get runner() {
		return this.api.runner(this.controller.signal);
	}

	status(text) {
		this.emit('status', text);
	}

	/** Resolves once the app has started; `finished` resolves when it exits or is stopped. */
	async start() {
		const { signal } = this.controller;
		this.phase = 'starting';
		try {
			const problem = videoProblem(this.state.video, this.exists);
			if (problem) throw new Error(problem);
			const selection = await this.api.selection({ ask: true, signal });
			if (!selection) throw new Error('Choose a scheme and an iOS simulator first.');
			this.udid = launch.destinationId(selection.destination);
			if (this.api.isDebuggingSimulator?.(this.udid)) {
				throw new Error('A debug session is using this simulator. Use Debug with Simulator Camera, or stop debugging first.');
			}
			this.status('Preparing the camera library...');
			this.dylib = await ensureKit({ kitDir: this.kitDir, storageDir: this.storageDir, run: (file, args, options) => this.runner.capture(file, args, options), signal });
			this.app = await this.build(selection);
			await this.install();
			await this.launch();
			this.phase = 'running';
		} catch (error) {
			await this.cleanup();
			this.phase = 'ended';
			throw signal.aborted ? new Error('Cancelled') : error;
		}
	}

	async build(selection) {
		this.status(`Building ${selection.scheme}...`);
		const runner = this.runner;
		let firstError;
		const record = line => {
			if (!firstError && /\berror:/.test(line)) firstError = line.replace(/^.*?error:\s*/, '');
			runner.log(line);
		};
		const result = await runner.stream('xcodebuild', launch.buildArgs(selection), { cwd: selection.root, onStdout: record, onStderr: record });
		if (result.aborted) throw new Error('Cancelled');
		if (result.code !== 0) throw new Error(firstError ? `The build failed: ${firstError}` : `The build failed (exit ${result.code}).`);
		const settings = await runner.capture('xcodebuild', launch.settingsArgs(selection), { cwd: selection.root });
		if (settings.code !== 0) throw new Error('Could not read the build settings.');
		return launch.parseApp(settings.stdout);
	}

	async install() {
		const capture = args => this.runner.capture('xcrun', args);
		const boot = await capture(['simctl', 'boot', this.udid]);
		if (boot.code !== 0 && boot.code !== BOOTED) throw new Error(`Could not boot the simulator: ${boot.stderr.trim()}`);
		this.simulatorUse = this.api.holdSimulator?.(this.udid);
		await this.simulatorUse?.ready?.(this.controller.signal);
		this.status(`Installing ${this.app.name}...`);
		const installed = await this.api.installSimulatorApp(capture, this.udid, this.app.appPath);
		if (installed.code !== 0) throw new Error(`Could not install ${this.app.name}: ${installed.stderr.trim()}`);
	}

	async launch() {
		this.controlDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rssc-'));
		await fs.promises.chmod(this.controlDir, 0o700);
		this.controlPath = path.join(this.controlDir, 'control.json');
		await control.write(this.controlPath, this.state);
		const environment = launch.cameraEnvironment({ dylib: this.dylib, settings: this.state, controlPath: this.controlPath });
		const env = { ...process.env, ...launch.simctlEnvironment(environment) };
		this.status(`Starting ${this.app.name}...`);
		let started;
		const launched = new Promise((resolve, reject) => {
			started = { resolve, reject };
		});
		const onStdout = line => {
			if (this.pid === undefined) {
				try {
					const { pid } = this.api.parseLaunch(line);
					this.pid = pid;
					started.resolve();
					return;
				} catch {}
			}
			this.appendLine(line);
		};
		const target = { udid: this.udid, bundleId: this.app.bundleId };
		this.finished = this.runner.stream('xcrun', launch.launchArgs(target), { env, onStdout, onStderr: line => this.appendLine(line) }).then(async result => {
			started.reject(new Error(`${this.app.name} did not start (simctl exit ${result.code}).`));
			await this.cleanup();
			this.phase = 'ended';
			this.emit('ended', result);
			return result;
		});
		const timer = setTimeout(() => started.reject(new Error(`${this.app.name} did not start in time.`)), LAUNCH_TIMEOUT_MS);
		try {
			await launched;
		} finally {
			clearTimeout(timer);
		}
	}

	/** Changes what the running app's camera plays: any of video, loop, fps, mirror, rotation, paused. */
	async update(changes) {
		this.state = { ...this.state, ...changes };
		if (this.phase === 'running' && this.controlPath) await control.write(this.controlPath, this.state);
	}

	restartVideo() {
		return this.update({ restart: (this.state.restart ?? 0) + 1 });
	}

	async stop() {
		if (this.phase === 'running' && this.app) {
			await this.api.runner(AbortSignal.timeout(5000)).capture('xcrun', launch.terminateArgs({ udid: this.udid, bundleId: this.app.bundleId })).catch(() => {});
		}
		this.controller.abort();
		await this.finished?.catch(() => {});
		await this.cleanup();
	}

	async cleanup() {
		this.simulatorUse?.dispose?.();
		this.simulatorUse = undefined;
		const dir = this.controlDir;
		this.controlDir = undefined;
		if (dir) await fs.promises.rm(dir, { recursive: true, force: true });
	}
}

module.exports = { CameraRun };
