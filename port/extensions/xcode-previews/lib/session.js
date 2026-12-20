'use strict';
// One preview host: the project's debug build, with the kit loaded, running on a simulator. The session builds,
// installs and launches it, talks to the kit over the channel, and tears everything down on stop(). It does not know
// the vscode API: the runner, the selection and the file lookup are handed in.
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Channel } = require('./channel');
const { ensureKit } = require('./kit-build');
const build = require('./build');
const crash = require('./crash');
const { readOutput } = require('./output');

const CONNECT_TIMEOUT_MS = 60_000;
const BOOTED = 149;

// "/path/File.swift:12:5: error: message" of the compiler.
const COMPILER_ERROR = /^(\/[^:\n]+\.swift):(\d+):(\d+): error: (.+)$/;

function firstCompilerError(lines) {
	for (const line of lines) {
		const match = COMPILER_ERROR.exec(line);
		if (match) {
			return { file: match[1], line: Number(match[2]), message: match[4] };
		}
	}
	const other = lines.find(line => /\berror:/.test(line));
	return other ? { message: other.replace(/^.*?error:\s*/, '') } : undefined;
}

class PreviewSession extends EventEmitter {
	constructor({ api, storageDir, kitDir, findFile, previewFile }) {
		super();
		this.api = api;
		this.storageDir = storageDir;
		this.kitDir = kitDir;
		this.findFile = findFile;
		this.previewFile = previewFile;
		this.controller = new AbortController();
		this.state = 'idle';
		this.channel = undefined;
		this.catalog = [];
		this.screen = undefined;
		this.bootedByUs = false;
		this.workDir = undefined;
		this.selection = undefined;
		this.app = undefined;
		this.dylib = undefined;
		this.lastShow = undefined;
		this.paused = false;
		this.busy = Promise.resolve();
		this.mode = 'host';
	}

	status(text) {
		this.emit('status', text);
	}

	get runner() {
		return this.api.runner(this.controller.signal);
	}

	/** Builds, installs and launches; resolves when the kit has sent its catalog. */
	start() {
		if (this.state !== 'idle') {
			return this.busy;
		}
		this.state = 'selecting';
		const start = this.prepare().then(() => this.buildAndLaunch());
		this.busy = start.catch(() => {
			if (!this.controller.signal.aborted && this.state !== 'crashed') {
				this.state = 'failed';
			}
		});
		return start;
	}

	async prepare() {
		const { signal } = this.controller;
		// A picker may still be open when its panel closes.
		let cancel;
		const cancelled = new Promise((_, reject) => {
			cancel = () => reject(new Error('Cancelled'));
			signal.addEventListener('abort', cancel, { once: true });
		});
		try {
			const previewFile = this.mode === 'host' ? this.previewFile : undefined;
			this.selection = await Promise.race([this.api.selection({ ask: true, signal, previewFile }), cancelled]);
		} finally {
			signal.removeEventListener('abort', cancel);
		}
		if (!this.selection) {
			throw new Error('Choose a scheme and a simulator first.');
		}
		this.udid = build.validateSelection(this.selection);
		this.checkSimulator();
		this.workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rspd-'));
		await fs.promises.chmod(this.workDir, 0o700);
		signal.throwIfAborted();
		if (this.selection.createHost) {
			const container = await this.selection.createHost(this.workDir);
			this.selection = { ...this.selection, container, root: this.workDir };
			signal.throwIfAborted();
		}
		this.status('Preparing the preview library...');
		this.dylib = await ensureKit({ kitDir: this.kitDir, storageDir: this.storageDir, run: (file, args, options) => this.runner.capture(file, args, options), signal });
	}

	checkSimulator() {
		this.controller.signal.throwIfAborted();
		if (this.api.isDebuggingSimulator(this.udid)) {
			throw new Error('A debug session is using this simulator. Choose another simulator or stop debugging.');
		}
	}

	async buildAndLaunch() {
		this.checkSimulator();
		await this.compile();
		await this.closeChannel();
		try {
			this.simulatorUse ??= this.api.holdSimulator?.(this.udid);
			await this.simulatorUse?.ready(this.controller.signal);
			await this.launch();
		} catch (error) {
			await this.closeChannel();
			if (!this.controller.signal.aborted) this.releaseSimulator();
			throw error;
		}
	}

	releaseSimulator() {
		this.simulatorUse?.dispose();
		this.simulatorUse = undefined;
	}

	async closeChannel() {
		const channel = this.channel;
		this.channel = undefined;
		await channel?.close();
	}

	async compile() {
		this.state = 'building';
		this.status(`Building ${this.selection.scheme}...`);
		let error;
		const runner = this.runner;
		const record = line => {
			if (!error?.file && line.includes('error:')) {
				const next = firstCompilerError([line]);
				if (!error || next?.file) {
					error = next;
				}
			}
			runner.log(line);
		};
		const result = await runner.stream('xcodebuild', build.buildArgs(this.selection), { cwd: this.selection.root, onStdout: record, onStderr: record });
		if (result.aborted) {
			throw new Error('Cancelled');
		}
		if (result.code !== 0) {
			const failure = new Error(error?.message ?? `The build failed (exit ${result.code}).`);
			const file = error?.file && await this.findFile?.(error.file);
			failure.location = file ? { file, line: error.line } : undefined;
			failure.kind = 'build';
			throw failure;
		}
		const settings = await runner.capture('xcodebuild', build.settingsArgs(this.selection), { cwd: this.selection.root });
		if (settings.code !== 0) {
			throw new Error('Could not read the build settings.');
		}
		this.app = build.parseApp(settings.stdout);
	}

	// UIKit persists a scene delegate by bundle id. Sharing that id with Run or F5 restores the wrong UI next time.
	async install(capture) {
		if (this.mode !== 'host') {
			const result = await this.api.installSimulatorApp(capture, this.udid, this.app.appPath);
			if (result.code !== 0) throw new Error(`Could not install the app: ${result.stderr.trim()}`);
			return this.app.bundleId;
		}
		const source = this.app.appPath;
		if (!path.isAbsolute(source) || !source.endsWith('.app') || !(await fs.promises.lstat(source)).isDirectory()) {
			throw new Error('Expected an application directory from the simulator build.');
		}
		const staged = path.join(this.workDir, 'Preview.app');
		const excluded = new Set(['PlugIns', 'Extensions', 'Watch', 'AppClips']);
		const bundleId = this.previewId ?? `dev.rscode.preview.${randomUUID()}`;
		try {
			await fs.promises.cp(source, staged, {
				recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE,
				filter: file => {
					this.controller.signal.throwIfAborted();
					return !excluded.has(path.relative(source, file));
				},
			});
			const plist = path.join(staged, 'Info.plist');
			if (!(await fs.promises.lstat(plist)).isFile()) throw new Error('Expected a regular application Info.plist.');
			const edited = await this.runner.capture('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', bundleId, plist]);
			if (edited.code !== 0) throw new Error('Could not set the preview application identifier.');
			const installed = await this.api.installSimulatorApp(capture, this.udid, staged);
			if (installed.code !== 0) throw new Error(`Could not install the preview: ${installed.stderr.trim()}`);
			this.previewId = bundleId;
			return bundleId;
		} finally {
			await fs.promises.rm(staged, { recursive: true, force: true });
		}
	}

	async launch() {
		const { udid } = this;
		const capture = (args, options) => {
			this.checkSimulator();
			return this.runner.capture('xcrun', args, options);
		};
		const boot = await capture(['simctl', 'boot', udid]);
		if (boot.code === 0) {
			this.bootedByUs = true;
		} else if (boot.code !== BOOTED) {
			throw new Error(`Could not boot the simulator: ${boot.stderr.trim()}`);
		}
		const bundleId = await this.install(capture);
		this.checkSimulator();
		const channel = new Channel();
		this.channel = channel;
		const { socketPath, token } = await channel.listen();
		this.stderrPath = path.join(this.workDir, 'stderr.txt');
		this.crashPath = path.join(this.workDir, 'crash.txt');
		await Promise.all([this.stderrPath, this.crashPath].map(file => fs.promises.rm(file, { force: true })));
		this.checkSimulator();
		let pid;
		channel.once('connected', hello => { pid = hello.pid; });
		channel.on('message', message => {
			if (message.type !== 'catalog') {
				this.onMessage(message);
			}
		});
		channel.on('frame', frame => this.emit('frame', frame));
		channel.on('disconnected', () => channel === this.channel && this.onDisconnected());
		this.state = 'launching';
		this.status('Starting the app...');
		const env = { ...process.env, ...build.launchEnvironment({ dylib: this.dylib, mode: this.mode, socketPath, token, crashPath: this.crashPath }) };
		if (this.mode === 'inspect') {
			delete env.SIMCTL_CHILD_RSPREVIEW_CRASH;
		}
		const launch = async () => {
			const result = await capture(build.launchArgs({ udid, bundleId, stderrPath: this.stderrPath }), { env });
			if (result.code !== 0) {
				throw new Error(`Could not launch the app: ${(result.stderr || result.stdout).trim().split('\n')[0]}`);
			}
			return this.api.parseLaunch(result.stdout);
		};
		// The app can send the entire catalog before simctl has returned its pid.
		const [ready, launched] = await Promise.all([this.waitFor(channel, this.mode === 'host' ? 'catalog' : 'connected'), launch()]);
		this.controller.signal.throwIfAborted();
		if (!channel.connected || launched.pid !== pid || launched.bundleId !== bundleId) {
			throw new Error('The preview host did not match the app just launched.');
		}
		this.state = 'ready';
		if (this.mode === 'host') {
			const previous = this.lastShow;
			this.lastShow = undefined;
			if (this.paused) {
				channel.send({ type: 'pause' });
			}
			this.onMessage(ready);
			if (!this.lastShow && !this.paused && previous && this.catalog.some(item => item.id === previous.id)) {
				this.show(previous);
			}
		}
	}

	waitFor(channel, event, timeout = CONNECT_TIMEOUT_MS) {
		const { signal } = this.controller;
		signal.throwIfAborted();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => done(new Error('The app did not answer in time.')), timeout);
			const source = event === 'connected' ? 'connected' : 'message';
			const done = (error, value) => {
				clearTimeout(timer);
				channel.off(source, onEvent);
				channel.off('disconnected', onLost);
				channel.off('closed', onLost);
				signal.removeEventListener('abort', onLost);
				error ? reject(error) : resolve(value);
			};
			const onEvent = message => {
				if (event === 'connected' || message.type === event) {
					done(undefined, message);
				}
			};
			const onLost = () => done(new Error('The app ended before the preview was ready.'));
			channel.on(source, onEvent);
			channel.once('disconnected', onLost);
			channel.once('closed', onLost);
			signal.addEventListener('abort', onLost, { once: true });
		});
	}

	onMessage(message) {
		if (message.type === 'catalog') {
			this.catalog = message.previews;
			this.screen = message.screen;
			this.emit('catalog', message);
		} else if (message.type === 'shown') {
			this.emit('shown', message);
		} else if ((message.type === 'error' && this.listenerCount('error')) || message.type === 'warning') {
			this.emit(message.type, message);
		} else if (message.type === 'hierarchy') {
			this.emit('hierarchy', message);
		}
	}

	async onDisconnected() {
		if (this.state === 'stopped' || this.state === 'building') {
			return;
		}
		const channel = this.channel;
		this.state = 'crashed';
		this.releaseSimulator();
		this.emit('lost');
		const diagnosis = await this.diagnose().catch(() => ({ message: 'The preview ended unexpectedly.' }));
		if (this.state === 'crashed' && this.channel === channel) {
			this.emit('crashed', diagnosis);
		}
	}

	/** What killed the app: the runtime's message with file and line, else the first frame in the workspace. */
	async diagnose() {
		// simctl copies stderr to its file a moment after the process ended.
		await new Promise(resolve => setTimeout(resolve, 300));
		const [stderr, frames] = await Promise.all([readOutput(this.stderrPath, 20_000, 'tail').catch(() => ''), readOutput(this.crashPath, 128 * 1024, 'head').catch(() => '')]);
		const runtime = crash.parseStderr(stderr);
		const parsed = crash.parseCrashFile(frames);
		let location;
		if (runtime?.file && runtime.line) {
			const file = await this.findFile?.(runtime.file);
			location = file ? { file, line: runtime.line } : undefined;
		}
		if (this.findFile && !location && parsed.frames.length > 0) {
			const symbolicated = [];
			for (const plan of crash.atosPlans(parsed.frames).slice(0, 16)) {
				this.controller.signal.throwIfAborted();
				const result = await this.runner.capture('xcrun', plan.args);
				symbolicated.push(...crash.parseAtos(result.stdout));
			}
			const files = new Map();
			for (const item of symbolicated) {
				if (item.file && !files.has(item.file)) {
					files.set(item.file, await this.findFile(item.file));
				}
			}
			const frame = crash.firstUserFrame(symbolicated, name => files.get(name));
			location = frame ? { file: frame.file, line: frame.line } : undefined;
		}
		const message = runtime?.message ?? (parsed.signal ? `The preview crashed (signal ${parsed.signal}).` : 'The preview ended unexpectedly.');
		return { message, location };
	}

	show(options) {
		this.lastShow = options;
		this.channel?.send({ type: 'show', ...options });
	}

	input(message) {
		if (['touch', 'scroll'].includes(message.type)) {
			this.channel?.send(message);
		}
	}

	setPaused(paused) {
		if (this.paused !== paused) {
			this.paused = paused;
			this.channel?.send({ type: paused ? 'pause' : 'resume' });
		}
	}

	/** Rebuilds after a save and starts the host again, showing the same preview. */
	async refresh() {
		const run = async () => {
			if (!this.dylib || this.controller.signal.aborted) {
				return;
			}
			try {
				await this.buildAndLaunch();
				this.emit('refreshed');
			} catch (error) {
				if (!this.controller.signal.aborted) {
					this.state = 'failed';
					this.emit('failed', error);
				}
			}
		};
		this.busy = this.busy.then(run);
		return this.busy;
	}

	stop({ terminate = true } = {}) {
		this.closing ??= this.cleanup(terminate).finally(() => this.releaseSimulator());
		return this.closing;
	}

	async cleanup(terminate) {
		this.state = 'stopped';
		this.controller.abort();
		await this.busy;
		// EOF exits just our preview host. A new process may already own the same bundle id.
		await this.closeChannel();
		// A crashed preview has already released its reservation. Avoid shutting down
		// a simulator another tool has since started using for test discovery.
		let idle = true;
		if (!this.simulatorUse && (this.previewId || this.bootedByUs)) {
			this.simulatorUse = this.api.holdSimulator?.(this.udid);
			await this.simulatorUse?.ready(AbortSignal.timeout(5000)).catch(() => { idle = false; });
		}
		if (idle && this.previewId) {
			await this.api.runner(AbortSignal.timeout(5000)).capture('xcrun', ['simctl', 'uninstall', this.udid, this.previewId]).catch(() => {});
		}
		if (idle && terminate && this.bootedByUs && !this.api.isDebuggingSimulator(this.udid)) {
			await this.api.runner(AbortSignal.timeout(5000)).capture('xcrun', ['simctl', 'shutdown', this.udid]).catch(() => {});
		}
		if (this.workDir) {
			await fs.promises.rm(this.workDir, { recursive: true, force: true });
		}
		this.emit('closed');
	}
}

module.exports = { PreviewSession, firstCompilerError };
