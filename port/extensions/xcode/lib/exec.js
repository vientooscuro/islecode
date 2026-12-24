'use strict';
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

const MAX_LINE = 64 * 1024;
const MAX_CAPTURE = 8 * 1024 * 1024;
const QUIET_MS = 1000;

// Splits a byte stream into lines without buffering more than `maxLine` characters of a line.
class LineSplitter {
	constructor(onLine, maxLine = MAX_LINE) {
		this.onLine = onLine;
		this.maxLine = maxLine;
		this.decoder = new StringDecoder('utf8');
		this.pending = '';
		this.overflow = false;
	}

	push(chunk) {
		const text = this.decoder.write(chunk);
		let start = 0;
		for (let end = text.indexOf('\n', start); end !== -1; end = text.indexOf('\n', start)) {
			this.add(text.slice(start, end));
			this.emit();
			start = end + 1;
		}
		this.add(text.slice(start));
	}

	flush() {
		this.add(this.decoder.end());
		if (this.pending || this.overflow) {
			this.emit();
		}
	}

	add(text) {
		const room = this.maxLine - this.pending.length;
		if (text.length > room) {
			this.overflow = true;
		}
		this.pending += text.slice(0, Math.max(room, 0));
	}

	emit() {
		this.onLine(this.pending.endsWith('\r') ? this.pending.slice(0, -1) : this.pending);
		this.pending = '';
		this.overflow = false;
	}
}

function killGroup(child, signal) {
	try {
		process.kill(process.platform === 'win32' ? child.pid : -child.pid, signal);
	} catch (error) {
		if (error.code !== 'ESRCH') {
			try {
				child.kill(signal);
			} catch {}
		}
	}
}

// Runs a tool with an argument array (never a shell), in its own process group. Aborting sends `stopSignal` to the
// group, then SIGKILL after `graceMs`; a child that exited leaves no stragglers either. `background` (lib/background.js)
// decides the priority of the tool and its children.
function run(file, args, { cwd, env, signal, stopSignal = 'SIGTERM', graceMs = 5000, background, onStdout, onStderr } = {}) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			resolve({ code: null, signal: null, aborted: true });
			return;
		}
		const child = spawn(file, args, { cwd, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
		background?.started(child);
		let aborted = false;
		let timer;
		const out = new LineSplitter(line => onStdout?.(line));
		const err = new LineSplitter(line => onStderr?.(line));
		const onAbort = () => {
			aborted = true;
			killGroup(child, stopSignal);
			timer = setTimeout(() => killGroup(child, 'SIGKILL'), graceMs);
		};
		signal?.addEventListener('abort', onAbort, { once: true });
		let received = 0;
		child.stdout.on('data', chunk => {
			received++;
			out.push(chunk);
		});
		child.stderr.on('data', chunk => {
			received++;
			err.push(chunk);
		});
		child.on('error', error => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			reject(error);
		});
		let finished = false;
		const finish = (code, exitSignal) => {
			if (finished) {
				return;
			}
			finished = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			out.flush();
			err.flush();
			if (aborted) {
				killGroup(child, 'SIGKILL');
			}
			resolve({ code, signal: exitSignal, aborted });
		};
		child.on('close', finish);
		// A process the tool left behind can hold the pipes, so 'close' may never come: after the exit, the result is ready
		// once nothing arrived for QUIET_MS. setImmediate lets a busy event loop read what already waits in the pipes.
		child.on('exit', (code, exitSignal) => {
			const settle = () => {
				const before = received;
				setTimeout(() => setImmediate(() => {
					if (!finished) {
						received === before ? finish(code, exitSignal) : settle();
					}
				}), QUIET_MS).unref();
			};
			settle();
		});
	});
}

// Runs a tool and keeps at most `maxBytes` of each stream.
async function capture(file, args, { maxBytes = MAX_CAPTURE, ...options } = {}) {
	const streams = { stdout: [], stderr: [] };
	const sizes = { stdout: 0, stderr: 0 };
	let truncated = false;
	const keep = name => line => {
		const text = `${line}\n`;
		const room = maxBytes - sizes[name];
		if (text.length > room) {
			truncated = true;
		}
		if (room > 0) {
			streams[name].push(text.slice(0, room));
			sizes[name] += Math.min(text.length, room);
		}
	};
	const result = await run(file, args, { ...options, onStdout: keep('stdout'), onStderr: keep('stderr') });
	return { ...result, stdout: streams.stdout.join(''), stderr: streams.stderr.join(''), truncated };
}

module.exports = { run, capture, LineSplitter, killGroup };
