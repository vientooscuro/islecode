'use strict';
// The client of the helper process (helper/main.swift): one process kept alive between requests and spoken to in
// JSON lines, ended after a quiet minute so that a model it loaded does not stay in memory. A request can be
// cancelled; one the helper does not finish within KILL_AFTER_MS of its cancel kills the process.
const { spawn } = require('node:child_process');

const IDLE_MS = 60 * 1000;
const KILL_AFTER_MS = 5000;
const MAX_LINE = 64 * 1024 * 1024;

class HelperRequestError extends Error {
	constructor(code, message) {
		super(message);
		this.code = code;
	}
}

class HelperClient {
	/** `command()` resolves [file, ...args] of the helper; it may build it first. */
	constructor({ command, idleMs = IDLE_MS, killAfterMs = KILL_AFTER_MS, spawnProcess = spawn }) {
		this.command = command;
		this.idleMs = idleMs;
		this.killAfterMs = killAfterMs;
		this.spawnProcess = spawnProcess;
		this.child = undefined;
		this.starting = undefined;
		this.pending = new Map();
		this.nextId = 1;
		this.buffer = '';
		this.stderr = '';
		this.idleTimer = undefined;
		this.disposed = false;
		this.starts = 0;
	}

	get running() {
		return Boolean(this.child);
	}

	async start() {
		if (this.child) return this.child;
		this.starting ??= (async () => {
			const [file, ...args] = await this.command();
			if (this.disposed) {
				throw new HelperRequestError('disposed', 'The Core ML helper was stopped.');
			}
			const child = this.spawnProcess(file, args, { stdio: ['pipe', 'pipe', 'pipe'] });
			this.starts++;
			this.child = child;
			this.buffer = '';
			this.stderr = '';
			child.stdout.setEncoding('utf8');
			child.stdout.on('data', chunk => this.onData(child, chunk));
			child.stderr.setEncoding('utf8');
			child.stderr.on('data', chunk => {
				this.stderr = (this.stderr + chunk).slice(-4096);
			});
			child.stdin.on('error', () => {});
			child.on('error', error => this.onExit(child, `${error.message}`));
			child.on('exit', (code, signal) => this.onExit(child, signal ? `signal ${signal}` : `exit code ${code}`));
			return child;
		})().finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	onData(child, chunk) {
		if (child !== this.child) return;
		this.buffer += chunk;
		if (this.buffer.length > MAX_LINE) {
			this.kill('The Core ML helper sent a line longer than the limit.');
			return;
		}
		let index;
		while ((index = this.buffer.indexOf('\n')) >= 0) {
			const line = this.buffer.slice(0, index);
			this.buffer = this.buffer.slice(index + 1);
			if (line.trim()) this.onMessage(line);
		}
	}

	onMessage(line) {
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		const request = this.pending.get(message?.id);
		if (!request) return;
		if (message.progress !== undefined) {
			request.onProgress?.(message.progress);
			return;
		}
		this.settle(message.id);
		if (message.error) {
			request.reject(new HelperRequestError(String(message.error.code ?? 'failed'), String(message.error.message ?? 'The Core ML helper failed.')));
		} else {
			request.resolve(message.result ?? {});
		}
	}

	onExit(child, reason) {
		if (child !== this.child) return;
		this.child = undefined;
		clearTimeout(this.idleTimer);
		const detail = this.stderr.trim().split('\n').at(-1);
		for (const [id, request] of [...this.pending]) {
			this.settle(id);
			request.reject(new HelperRequestError(request.cancelled ? 'cancelled' : 'helper-exited', request.cancelled ? 'Cancelled.' : `The Core ML helper stopped (${reason})${detail ? `: ${detail}` : ''}.`));
		}
	}

	settle(id) {
		const request = this.pending.get(id);
		if (!request) return;
		this.pending.delete(id);
		clearTimeout(request.killTimer);
		request.cleanup?.();
		this.scheduleIdle();
	}

	scheduleIdle() {
		clearTimeout(this.idleTimer);
		if (this.pending.size === 0 && this.child && this.idleMs > 0) {
			this.idleTimer = setTimeout(() => this.stop(), this.idleMs);
			this.idleTimer.unref?.();
		}
	}

	/** Sends a request; resolves its result or rejects a HelperRequestError (`cancelled` after `signal` aborts). */
	async request(method, params = {}, { signal, onProgress } = {}) {
		if (signal?.aborted) {
			throw new HelperRequestError('cancelled', 'Cancelled.');
		}
		const child = await this.start();
		clearTimeout(this.idleTimer);
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const request = { resolve, reject, onProgress, cancelled: false };
			if (signal) {
				const abort = () => this.cancel(id);
				signal.addEventListener('abort', abort, { once: true });
				request.cleanup = () => signal.removeEventListener('abort', abort);
			}
			this.pending.set(id, request);
			child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
		});
	}

	cancel(id) {
		const request = this.pending.get(id);
		if (!request || request.cancelled) return;
		request.cancelled = true;
		this.child?.stdin.write(`${JSON.stringify({ method: 'cancel', params: { id } })}\n`);
		request.killTimer = setTimeout(() => this.kill('Cancelled.'), this.killAfterMs);
		request.killTimer.unref?.();
	}

	kill(reason) {
		const child = this.child;
		if (!child) return;
		child.kill('SIGKILL');
		this.onExit(child, reason);
	}

	/** Ends the process by closing its input, as an idle helper does. */
	stop() {
		const child = this.child;
		if (!child) return;
		if (this.pending.size) {
			this.kill('stopped');
			return;
		}
		child.stdin.end();
		const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
		timer.unref?.();
		child.once('exit', () => clearTimeout(timer));
	}

	dispose() {
		this.disposed = true;
		clearTimeout(this.idleTimer);
		this.kill('disposed');
	}
}

module.exports = { HelperClient, HelperRequestError, IDLE_MS };
