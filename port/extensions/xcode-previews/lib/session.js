'use strict';
// One preview host: the project's debug build, with the kit loaded, running on a simulator. The session builds,
// installs and launches it, talks to the kit over the channel, and tears everything down on stop(). It does not know
// the vscode API: the runner, the selection and the file lookup are handed in.
const fs = require('node:fs');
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
	constructor({ api, storageDir, kitDir, findFile }) {
		super();
		this.api = api;
		this.storageDir = storageDir;
		this.kitDir = kitDir;
		this.findFile = findFile;
		this.controller = new AbortController();
		this.state = 'idle';
		this.channel = undefined;
		this.catalog = [];
		this.screen = undefined;
		this.current = undefined;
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
	async start() {
		this.workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rspd-'));
		await fs.promises.chmod(this.workDir, 0o700);
		this.selection = await this.api.selection({ ask: true, signal: this.controller.signal });
		if (!this.selection) {
			throw new Error('Choose a scheme and a simulator first.');
		}
		if (this.selection.destination.type !== 'iOSSimulator') {
			throw new Error('Previews run on an iOS simulator: choose one as the destination.');
		}
		this.status('Preparing the preview library...');
		this.dylib = await ensureKit({ kitDir: this.kitDir, storageDir: this.storageDir, run: (file, args, options) => this.runner.capture(file, args, options), signal: this.controller.signal });
		await this.buildAndLaunch();
	}

	async buildAndLaunch() {
		await this.compile();
		await this.launch();
	}

	async compile() {
		this.state = 'building';
		this.status(`Building ${this.selection.scheme}...`);
		const lines = [];
		const record = line => {
			lines.push(line);
			this.runner.log(line);
		};
		const result = await this.runner.stream('xcodebuild', build.buildArgs(this.selection), { cwd: this.selection.root, onStdout: record, onStderr: record });
		if (result.aborted) {
			throw new Error('Cancelled');
		}
		if (result.code !== 0) {
			const error = firstCompilerError(lines) ?? { message: `The build failed (exit ${result.code}).` };
			const failure = new Error(error.message);
			failure.location = error.file ? { file: error.file, line: error.line } : undefined;
			failure.kind = 'build';
			throw failure;
		}
		const settings = await this.runner.capture('xcodebuild', build.settingsArgs(this.selection), { cwd: this.selection.root });
		this.app = build.parseApp(settings.stdout);
	}

	async launch() {
		const { destination } = this.selection;
		const udid = destination.id;
		const capture = (args, options) => this.runner.capture('xcrun', args, options);
		const boot = await capture(['simctl', 'boot', udid]);
		if (boot.code === 0) {
			this.bootedByUs = true;
		} else if (boot.code !== BOOTED) {
			throw new Error(`Could not boot the simulator: ${boot.stderr.trim()}`);
		}
		const install = await capture(['simctl', 'install', udid, this.app.appPath]);
		if (install.code !== 0) {
			throw new Error(`Could not install the app: ${install.stderr.trim()}`);
		}
		await this.channel?.close();
		const channel = new Channel();
		this.channel = channel;
		const { socketPath, token } = await channel.listen();
		this.stderrPath = path.join(this.workDir, 'stderr.txt');
		this.crashPath = path.join(this.workDir, 'crash.txt');
		await fs.promises.rm(this.crashPath, { force: true });
		channel.on('message', message => this.onMessage(message));
		channel.on('frame', frame => this.emit('frame', frame));
		channel.on('disconnected', () => channel === this.channel && this.onDisconnected());
		this.state = 'launching';
		this.status('Starting the app...');
		const env = build.launchEnvironment({ dylib: this.dylib, mode: this.mode, socketPath, token, crashPath: this.crashPath });
		const launch = await capture(build.launchArgs({ udid, bundleId: this.app.bundleId, stderrPath: this.stderrPath }), { env: { ...process.env, ...env } });
		if (launch.code !== 0) {
			throw new Error(`Could not launch the app: ${(launch.stderr || launch.stdout).trim().split('\n')[0]}`);
		}
		await this.waitFor(channel, 'catalog');
		this.state = 'ready';
	}

	waitFor(channel, event) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => done(new Error('The app did not start the preview host in time. It may have crashed at launch.')), CONNECT_TIMEOUT_MS);
			const done = error => {
				clearTimeout(timer);
				this.off('catalog', onEvent);
				this.off('lost', onLost);
				error ? reject(error) : resolve();
			};
			const onEvent = () => done();
			const onLost = () => done(new Error('The app ended before the preview was ready.'));
			this.on(event, onEvent);
			this.on('lost', onLost);
		});
	}

	onMessage(message) {
		if (message.type === 'catalog') {
			this.catalog = message.previews;
			this.screen = message.screen;
			this.emit('catalog', message);
		} else if (message.type === 'shown') {
			this.emit('shown', message);
		} else if (message.type === 'error' || message.type === 'warning') {
			this.emit(message.type, message);
		} else if (message.type === 'hierarchy') {
			this.emit('hierarchy', message);
		}
	}

	async onDisconnected() {
		if (this.state === 'stopped' || this.state === 'building') {
			return;
		}
		this.emit('lost');
		this.state = 'crashed';
		this.emit('crashed', await this.diagnose());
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
			const file = await this.findFile(runtime.file);
			location = file ? { file, line: runtime.line } : undefined;
		}
		if (!location && parsed.frames.length > 0) {
			const symbolicated = [];
			for (const plan of crash.atosPlans(parsed.frames)) {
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
			if (this.state === 'stopped') {
				return;
			}
			try {
				await this.buildAndLaunch();
				if (this.lastShow) {
					this.show(this.lastShow);
				}
				this.emit('refreshed');
			} catch (error) {
				this.state = 'failed';
				this.emit('failed', error);
			}
		};
		this.busy = this.busy.then(run);
		return this.busy;
	}

	async stop() {
		if (this.state === 'stopped') {
			return;
		}
		this.state = 'stopped';
		this.controller.abort();
		await this.channel?.close();
		const udid = this.selection?.destination.id;
		const quiet = { signal: undefined };
		if (udid && this.app) {
			await this.api.runner(quiet.signal).capture('xcrun', ['simctl', 'terminate', udid, this.app.bundleId]).catch(() => {});
		}
		if (udid && this.bootedByUs) {
			await this.api.runner(quiet.signal).capture('xcrun', ['simctl', 'shutdown', udid]).catch(() => {});
		}
		if (this.workDir) {
			await fs.promises.rm(this.workDir, { recursive: true, force: true });
		}
		this.emit('closed');
	}
}

module.exports = { PreviewSession, firstCompilerError };
