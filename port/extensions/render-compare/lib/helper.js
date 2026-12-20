'use strict';
// The host's end of a helper process: JSON lines both ways (helper/main.swift). Each request is a promise; progress
// lines go to its `onProgress`; an aborted signal sends the helper a cancel and settles the promise at once.
const childProcess = require('node:child_process');

class CancelledError extends Error {
	constructor() {
		super('Cancelled');
		this.cancelled = true;
	}
}

const STDERR_TAIL = 4096;

class HelperClient {
	/** `spawn` is child_process.spawn's shape, replaced in tests. */
	constructor({ command, args = [], spawn = childProcess.spawn, onExit } = {}) {
		this.command = command;
		this.args = args;
		this.spawnProcess = spawn;
		this.onExit = onExit;
		this.child = undefined;
		this.nextId = 1;
		this.pending = new Map();
		this.chunks = [];
		this.stderr = '';
		this.exited = false;
		this.ready = undefined;
	}

	/** Starts the process; resolves when it says it is ready. */
	start() {
		if (this.ready) return this.ready;
		this.ready = new Promise((resolve, reject) => {
			this.resolveReady = resolve;
			this.rejectReady = reject;
		});
		const child = this.child = this.spawnProcess(this.command, this.args, { stdio: ['pipe', 'pipe', 'pipe'] });
		child.stdout.on('data', chunk => this.receive(chunk));
		child.stderr?.on('data', chunk => {
			this.stderr = (this.stderr + chunk.toString()).slice(-STDERR_TAIL);
		});
		child.stdin?.on?.('error', () => {});
		child.on('error', error => this.exit(error));
		child.on('close', code => this.exit(new Error(`The Render Compare helper stopped${code === null || code === undefined ? '' : ` (exit code ${code})`}${this.stderr.trim() ? `: ${this.stderr.trim().split('\n').at(-1)}` : '.'}`)));
		return this.ready;
	}

	receive(chunk) {
		let start = 0;
		for (let index = chunk.indexOf(10); index !== -1; index = chunk.indexOf(10, start)) {
			this.chunks.push(chunk.subarray(start, index));
			const line = Buffer.concat(this.chunks).toString('utf8');
			this.chunks = [];
			start = index + 1;
			this.line(line);
		}
		if (start < chunk.length) this.chunks.push(chunk.subarray(start));
	}

	line(text) {
		let message;
		try {
			message = JSON.parse(text);
		} catch {
			return;
		}
		if (!message || typeof message !== 'object') return;
		if (message.ready) {
			this.resolveReady?.();
			return;
		}
		const entry = this.pending.get(message.id);
		if (!entry) return;
		if ('progress' in message) {
			if (!entry.settled) entry.onProgress?.(message.progress);
			return;
		}
		this.pending.delete(message.id);
		entry.signal?.removeEventListener('abort', entry.abort);
		if (entry.settled) return;
		entry.settled = true;
		if ('error' in message) entry.reject(message.cancelled ? new CancelledError() : new Error(String(message.error)));
		else entry.resolve(message.result ?? {});
	}

	exit(error) {
		if (this.exited) return;
		this.exited = true;
		this.rejectReady?.(error);
		for (const entry of this.pending.values()) {
			entry.signal?.removeEventListener('abort', entry.abort);
			if (!entry.settled) entry.reject(error);
		}
		this.pending.clear();
		this.onExit?.(error);
	}

	write(message) {
		if (this.exited || !this.child?.stdin) return false;
		this.child.stdin.write(JSON.stringify(message) + '\n');
		return true;
	}

	/** Sends `op` with `params`; resolves with the result, rejects with the helper's error or a CancelledError. */
	request(op, params = {}, { onProgress, signal } = {}) {
		if (signal?.aborted) return Promise.reject(new CancelledError());
		if (this.exited) return Promise.reject(new Error('The Render Compare helper is not running.'));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const entry = { resolve, reject, onProgress, signal, settled: false };
			entry.abort = () => {
				if (entry.settled) return;
				entry.settled = true;
				this.write({ op: 'cancel', target: id });
				reject(new CancelledError());
			};
			this.pending.set(id, entry);
			signal?.addEventListener('abort', entry.abort, { once: true });
			this.write({ id, op, ...params });
		});
	}

	get busy() {
		return [...this.pending.values()].some(entry => !entry.settled);
	}

	/** Closes stdin, which ends the helper; kills it if it is still there a second later. */
	dispose() {
		if (!this.child) return;
		const child = this.child;
		try {
			child.stdin?.end();
		} catch {
			// Already closed.
		}
		const timer = setTimeout(() => child.kill?.('SIGKILL'), 1000);
		timer.unref?.();
		this.exit(new CancelledError());
	}
}

module.exports = { HelperClient, CancelledError };
