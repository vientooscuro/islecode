'use strict';
// One Run with Simulator Camera: prepares the library and the control file, then has rscode.xcode build, install and
// launch the selected scheme through Run's own console launch (api.js launchSimulatorApp) with the library's
// variables, so the app's lines reach the Xcode output and the extensions observing it. While the app runs, update()
// rewrites the control file the library polls. It does not know the vscode API: the Xcode API is handed in.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ensureKit } = require('./kit-build');
const launch = require('./launch');
const control = require('./control');
const { videoProblem } = require('./settings');

class CameraRun extends EventEmitter {
	constructor({ api, kitDir, storageDir, settings, exists = fs.existsSync }) {
		super();
		this.api = api;
		this.kitDir = kitDir;
		this.storageDir = storageDir;
		this.exists = exists;
		this.controller = new AbortController();
		this.state = { ...settings, paused: false, restart: 0 };
		this.phase = 'idle';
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
			launch.destinationId(selection.destination);
			this.status('Preparing the camera library...');
			const runner = this.api.runner(signal);
			const dylib = await ensureKit({ kitDir: this.kitDir, storageDir: this.storageDir, run: (file, args, options) => runner.capture(file, args, options), signal });
			this.controlDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rssc-'));
			await fs.promises.chmod(this.controlDir, 0o700);
			this.controlPath = path.join(this.controlDir, 'control.json');
			await control.write(this.controlPath, this.state);
			this.status(`Building and launching ${selection.scheme}...`);
			await this.launch(selection, launch.cameraEnvironment({ dylib, settings: this.state, controlPath: this.controlPath }));
		} catch (error) {
			const cancelled = signal.aborted && !this.failure;
			this.controller.abort();
			await this.finished?.catch(() => {});
			await this.cleanup();
			this.phase = 'ended';
			throw cancelled ? new Error('Cancelled') : error;
		}
	}

	launch(selection, environment) {
		return new Promise((resolve, reject) => {
			const onLaunch = launched => {
				this.bundleId = launched.bundleId;
				this.phase = 'running';
				resolve();
			};
			this.finished = this.api.launchSimulatorApp({ selection, environment, signal: this.controller.signal, onLaunch }).then(async result => {
				reject(new Error(result ? 'The app ended before it started.' : 'Cancelled'));
				await this.end(result);
				return result;
			}, async error => {
				this.failure = error;
				reject(error);
				await this.end({ error });
				return { error };
			});
		});
	}

	async end(result) {
		await this.cleanup();
		const wasRunning = this.phase === 'running';
		this.phase = 'ended';
		if (wasRunning) this.emit('ended', result);
	}

	/** Changes what the running app's camera plays: any of video, loop, fps, mirror, rotation, paused. */
	async update(changes) {
		this.state = { ...this.state, ...changes };
		if (this.phase === 'running' && this.controlDir) await control.write(this.controlPath, this.state);
	}

	restartVideo() {
		return this.update({ restart: (this.state.restart ?? 0) + 1 });
	}

	/** rscode.xcode's launch interrupts its simctl console, which ends the app. */
	async stop() {
		this.controller.abort();
		await this.finished?.catch(() => {});
		await this.cleanup();
	}

	async cleanup() {
		const dir = this.controlDir;
		this.controlDir = undefined;
		if (dir) await fs.promises.rm(dir, { recursive: true, force: true });
	}
}

module.exports = { CameraRun };
