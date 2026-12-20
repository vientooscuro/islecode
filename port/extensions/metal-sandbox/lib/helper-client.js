'use strict';
// One helper process per panel, kept alive between runs and spoken to in JSON lines over stdio: { id, op, ... } in,
// { id, ok, ... } out, after a first { ready, device } line. An aborted request sends { op: 'cancel', target } and
// rejects at once; its late reply is dropped.
const { spawn: nodeSpawn } = require('node:child_process');

const MAX_LINE = 256 * 1024 * 1024;
const STDERR_TAIL = 4096;

class HelperClient {
	constructor({ path, spawn = nodeSpawn, readyTimeoutMs = 20000 }) {
		this.path = path;
		this.spawnProcess = spawn;
		this.readyTimeoutMs = readyTimeoutMs;
		this.child = undefined;
		this.ready = undefined;
		this.pending = new Map();
		this.nextId = 1;
		this.device = undefined;
		this.disposed = false;
	}

	/** Starts the process if none runs; resolves the GPU's name. */
	start() {
		if (this.ready) return this.ready;
		const child = this.spawnProcess(this.path, [], { stdio: ['pipe', 'pipe', 'pipe'] });
		this.child = child;
		let buffer = '';
		let stderr = '';
		this.ready = new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				reject(new Error('The sandbox helper did not start.'));
				this.kill();
			}, this.readyTimeoutMs);
			this.onReady = message => {
				clearTimeout(timer);
				if (message.ready) {
					this.device = message.device;
					resolve(message.device);
				} else {
					reject(new Error(message.error ?? 'The sandbox helper did not start.'));
				}
			};
			this.onStartFailure = error => {
				clearTimeout(timer);
				reject(error);
			};
		});
		// Nobody may be waiting on start (a request that never came); keep the rejection from going unhandled.
		this.ready.catch(() => {});
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', chunk => {
			buffer += chunk;
			if (buffer.length > MAX_LINE) {
				this.fail(new Error('The sandbox helper sent a line too long to read.'));
				this.kill();
				return;
			}
			let newline;
			while ((newline = buffer.indexOf('\n')) >= 0) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				if (line.trim()) this.receive(line);
			}
		});
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', chunk => {
			stderr = (stderr + chunk).slice(-STDERR_TAIL);
		});
		child.stdin.on('error', () => {});
		const exited = (code, signal) => {
			if (this.child !== child) return;
			this.child = undefined;
			this.ready = undefined;
			const reason = stderr.trim().split('\n').at(-1);
			const error = new Error(`The sandbox helper stopped (${signal ?? `exit ${code}`})${reason ? `: ${reason}` : '.'}`);
			this.onStartFailure?.(error);
			this.fail(error);
		};
		child.on('exit', exited);
		child.on('error', error => {
			if (this.child !== child) return;
			this.child = undefined;
			this.ready = undefined;
			this.onStartFailure?.(error);
			this.fail(error);
		});
		return this.ready;
	}

	receive(line) {
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (!message || typeof message !== 'object') return;
		if ('ready' in message && message.id === undefined) {
			this.onReady?.(message);
			return;
		}
		const pending = this.pending.get(message.id);
		if (!pending) return;
		this.pending.delete(message.id);
		pending.resolve(message);
	}

	fail(error) {
		for (const [, pending] of this.pending) pending.reject(error);
		this.pending.clear();
	}

	send(message) {
		this.child?.stdin.write(`${JSON.stringify(message)}\n`);
	}

	/** Sends a request and resolves its reply. `signal` cancels it in the helper and rejects with an AbortError. */
	async request(message, { signal } = {}) {
		if (this.disposed) throw new Error('The sandbox helper is closed.');
		await this.start();
		if (signal?.aborted) throw abortError();
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const onAbort = () => {
				if (!this.pending.has(id)) return;
				this.pending.delete(id);
				this.send({ op: 'cancel', target: id });
				reject(abortError());
			};
			this.pending.set(id, {
				resolve: value => {
					signal?.removeEventListener('abort', onAbort);
					resolve(value);
				},
				reject: error => {
					signal?.removeEventListener('abort', onAbort);
					reject(error);
				},
			});
			signal?.addEventListener('abort', onAbort, { once: true });
			this.send({ ...message, id });
		});
	}

	kill() {
		const child = this.child;
		this.child = undefined;
		this.ready = undefined;
		if (!child) return;
		try {
			child.stdin.end();
			child.kill('SIGKILL');
		} catch {}
	}

	dispose() {
		this.disposed = true;
		this.fail(new Error('The sandbox helper is closed.'));
		this.kill();
	}
}

function abortError() {
	const error = new Error('Cancelled.');
	error.name = 'AbortError';
	return error;
}

module.exports = { HelperClient, abortError };
