'use strict';
// Runs a tool with an argument array (never a shell) and no synchronous I/O: `capture` keeps a bounded stdout,
// `stream` hands over each line. Aborting the signal interrupts the child (SIGINT, so that xctrace saves its trace).
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

const MAX_CAPTURE = 16 * 1024 * 1024;
const MAX_LINE = 64 * 1024;

function start(file, args, { signal, input, env } = {}) {
	const child = spawn(file, args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], signal, env: env ? { ...process.env, ...env } : undefined, killSignal: 'SIGINT' });
	if (input !== undefined) {
		child.stdin.on('error', () => {});
		child.stdin.end(input);
	}
	return child;
}

function finished(child) {
	return new Promise(resolve => {
		let done = false;
		const end = (code, aborted) => {
			if (done) return;
			done = true;
			resolve({ code, aborted });
		};
		let aborted = false;
		// An abort only sends the signal: wait for the child to exit, so that what it saves on SIGINT is there.
		child.on('error', error => {
			if (error.name === 'AbortError') aborted = true;
			else end(null, false);
		});
		child.on('close', code => end(code, aborted));
	});
}

async function capture(file, args, options = {}) {
	const child = start(file, args, options);
	const chunks = [];
	let size = 0;
	let stderr = '';
	child.stdout.on('data', chunk => {
		if (size < MAX_CAPTURE) chunks.push(chunk);
		size += chunk.length;
	});
	child.stderr.on('data', chunk => {
		if (stderr.length < 4096) stderr += chunk;
	});
	const { code, aborted } = await finished(child);
	return { code, aborted, stdout: Buffer.concat(chunks).toString('utf8'), stderr };
}

/** Calls onLine(text, 'stdout'|'stderr') per line; a line longer than MAX_LINE is cut there. */
async function stream(file, args, { onLine, ...options }) {
	const child = start(file, args, options);
	const split = name => {
		const decoder = new StringDecoder('utf8');
		let pending = '';
		const emit = line => {
			const text = line.endsWith('\r') ? line.slice(0, -1) : line;
			onLine(text.length > MAX_LINE ? text.slice(0, MAX_LINE) : text, name);
		};
		child[name].on('data', chunk => {
			const text = pending + decoder.write(chunk);
			let begin = 0;
			for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', begin)) {
				emit(text.slice(begin, end));
				begin = end + 1;
			}
			pending = text.slice(begin);
			if (pending.length > MAX_LINE) {
				emit(pending);
				pending = '';
			}
		});
		child[name].on('end', () => {
			pending += decoder.end();
			if (pending) emit(pending);
		});
	};
	split('stdout');
	split('stderr');
	return finished(child);
}

module.exports = { capture, stream };
