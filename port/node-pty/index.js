// VS Code ships node-pty in <appRoot>/node_modules/node-pty, and some extensions load it from there instead of
// bundling their own build: swiftlang.swift-vscode calls `require(`${vscode.env.appRoot}/node_modules/node-pty`)` at
// the top of a module, so without it the extension fails to load and never activates (rscode#1256). The port's
// extension host runs on Bun, which cannot load node-pty's N-API addon builds for Electron, but Bun.spawn opens a
// pseudo-terminal itself. This module gives node-pty's `spawn` API (node-pty/typings/node-pty.d.ts, IPty) on top of it.
// Loading it never throws; `spawn` throws where Bun's terminal is missing (the Node host, Windows), as an extension
// that catches node-pty's load errors expects of a failed spawn.
'use strict';

const { EventEmitter } = require('events');
const { constants } = require('os');

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

function available() {
	return typeof Bun !== 'undefined' && typeof Bun.Terminal === 'function' && process.platform !== 'win32';
}

function signalNumber(signal) {
	return typeof signal === 'string' ? constants.signals[signal] ?? 0 : signal ?? 0;
}

function disposable(emitter, event, listener) {
	emitter.on(event, listener);
	return { dispose: () => emitter.removeListener(event, listener) };
}

class Pty extends EventEmitter {
	constructor(file, args, options) {
		super();
		if (!available()) {
			throw new Error('node-pty: this RSCode extension host has no pseudo-terminal (Bun on macOS or Linux only)');
		}
		const argv = typeof args === 'string' ? args.split(/\s+/).filter(Boolean) : [...(args ?? [])];
		this.cols = options.cols > 0 ? options.cols : DEFAULT_COLS;
		this.rows = options.rows > 0 ? options.rows : DEFAULT_ROWS;
		this.process = file;
		this.handleFlowControl = false;
		this._exited = false;
		// node-pty decodes as UTF-8 unless `encoding` is null, which gives Buffers.
		const encoding = options.encoding === undefined ? 'utf8' : options.encoding;
		const decoder = encoding === null ? undefined : new TextDecoder(encoding);
		const env = { ...(options.env ?? process.env) };
		if (options.name) {
			env.TERM = options.name;
		}
		this._subprocess = Bun.spawn([file, ...argv], {
			cwd: options.cwd,
			env,
			terminal: {
				cols: this.cols,
				rows: this.rows,
				data: (_terminal, bytes) => {
					this.emit('data', decoder ? decoder.decode(bytes, { stream: true }) : Buffer.from(bytes));
				},
			},
		});
		this.pid = this._subprocess.pid;
		this._subprocess.exited.then(exitCode => {
			this._exited = true;
			const signal = signalNumber(this._subprocess.signalCode);
			this.emit('exit', exitCode ?? 0, signal);
			this._subprocess.terminal?.close();
		});
	}

	get onData() {
		return listener => disposable(this, 'data', listener);
	}

	get onExit() {
		return listener => disposable(this, 'exit', (exitCode, signal) => listener({ exitCode, signal }));
	}

	write(data) {
		if (!this._exited) {
			this._subprocess.terminal.write(data);
		}
	}

	resize(cols, rows) {
		if (!(cols > 0 && rows > 0 && Number.isFinite(cols) && Number.isFinite(rows))) {
			throw new Error('resizing must be done using positive cols and rows');
		}
		this.cols = cols;
		this.rows = rows;
		if (!this._exited) {
			this._subprocess.terminal.resize(cols, rows);
		}
	}

	clear() { }

	kill(signal) {
		if (!this._exited) {
			this._subprocess.kill(signal ?? 'SIGHUP');
		}
	}

	pause() { }

	resume() { }
}

function spawn(file, args, options) {
	return new Pty(file, args, options ?? {});
}

module.exports = { spawn, fork: spawn, createTerminal: spawn };
