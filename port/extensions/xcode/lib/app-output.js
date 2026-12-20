'use strict';
// The output of an app a debug session launched in a simulator. `simctl launch --wait-for-debugger` leaves the app's
// stdout and stderr nowhere, so the launch redirects them (--stdout, --stderr) to two files in a private folder; one
// tail per session reads what is new in both, without blocking, and hands over whole lines.
//
// The folder is in the simulator's own tmp (<device>/data/tmp): the simulator cannot create a file in the Mac's temporary
// folders (/var/folders, /private/tmp), where simctl then redirects to nothing.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const STREAMS = ['stdout', 'stderr'];
const MAX_LINE = 64 * 1024;
const READ = 64 * 1024;

const paths = { devices: path.join(os.homedir(), 'Library/Developer/CoreSimulator/Devices') };

/** The tmp folder of a simulator of the default device set, or undefined when there is no such simulator. */
async function simulatorTemp(udid) {
	if (typeof udid !== 'string' || !/^[0-9A-Fa-f-]{1,64}$/.test(udid)) return undefined;
	const data = path.join(paths.devices, udid.toUpperCase(), 'data');
	try {
		if (!(await fs.stat(data)).isDirectory()) return undefined;
		await fs.mkdir(path.join(data, 'tmp'), { recursive: true });
		return path.join(data, 'tmp');
	} catch {
		return undefined;
	}
}

/** A folder only this user can read, with the two empty files simctl writes to. */
async function createFiles(tmp) {
	const dir = await fs.mkdtemp(path.join(tmp, 'rscode-app-output-'));
	const files = { dir, stdout: path.join(dir, 'stdout.log'), stderr: path.join(dir, 'stderr.log') };
	await Promise.all(STREAMS.map(stream => fs.writeFile(files[stream], '', { mode: 0o600 })));
	return files;
}

/**
 * Follows both files with one timer: every `intervalMs` it reads what each file gained. onLines(stream, lines) gets the
 * whole lines of one read together; a partial line waits for its end. A file that shrinks or is another file now was
 * truncated or replaced: reading starts again at its beginning.
 */
class OutputTail {
	constructor(files, onLines, { intervalMs = 150 } = {}) {
		this.files = files;
		this.onLines = onLines;
		this.intervalMs = intervalMs;
		this.state = Object.fromEntries(STREAMS.map(stream => [stream, { offset: 0, pending: '', decoder: new StringDecoder('utf8') }]));
		this.timer = undefined;
		this.stopped = false;
		this.reading = undefined;
	}

	start() {
		this.schedule();
		return this;
	}

	schedule() {
		if (this.stopped) return;
		this.timer = setTimeout(() => {
			this.reading = this.poll().finally(() => {
				this.reading = undefined;
				this.schedule();
			});
		}, this.intervalMs);
		this.timer.unref?.();
	}

	async poll() {
		for (const stream of STREAMS) await this.read(stream);
	}

	async read(stream) {
		const state = this.state[stream];
		let handle;
		try {
			handle = await fs.open(this.files[stream], 'r');
			const { size, ino } = await handle.stat();
			if (size < state.offset || (state.ino !== undefined && ino !== state.ino)) {
				this.emit(stream, state, state.pending + state.decoder.end(), true);
				state.offset = 0;
				state.pending = '';
				state.decoder = new StringDecoder('utf8');
			}
			state.ino = ino;
			const buffer = Buffer.allocUnsafe(READ);
			while (state.offset < size) {
				const { bytesRead } = await handle.read(buffer, 0, Math.min(READ, size - state.offset), state.offset);
				if (!bytesRead) break;
				state.offset += bytesRead;
				this.emit(stream, state, state.pending + state.decoder.write(buffer.subarray(0, bytesRead)), false);
			}
		} catch {
			// The file is gone (the session is ending) or not there yet.
		} finally {
			await handle?.close().catch(() => {});
		}
	}

	emit(stream, state, text, flush) {
		const lines = [];
		let start = 0;
		for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
			lines.push(text.slice(start, end > start && text[end - 1] === '\r' ? end - 1 : end));
			start = end + 1;
		}
		let rest = text.slice(start);
		if (flush || rest.length > MAX_LINE) {
			if (rest) lines.push(rest.slice(0, MAX_LINE));
			rest = '';
		}
		state.pending = rest;
		if (lines.length) this.onLines(stream, lines);
	}

	/** Reads what is left, passes on the last partial lines and deletes the folder. */
	async stop({ remove = true } = {}) {
		if (this.stopped) return;
		this.stopped = true;
		clearTimeout(this.timer);
		await this.reading;
		await this.poll();
		for (const stream of STREAMS) {
			const state = this.state[stream];
			this.emit(stream, state, state.pending + state.decoder.end(), true);
		}
		if (remove) await fs.rm(this.files.dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Passes lines to the extensions observing app output (api.js::observeAppOutput); with none it does nothing. */
function notify(listeners, line, texts) {
	if (!listeners?.size) return;
	for (const text of texts) {
		const event = { ...line, text };
		for (const listener of listeners) {
			try {
				listener(event);
			} catch {}
		}
	}
}

module.exports = { paths, simulatorTemp, createFiles, OutputTail, notify };
