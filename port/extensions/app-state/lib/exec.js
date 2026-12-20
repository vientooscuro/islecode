'use strict';
// Runs a tool with an argument array (never a shell) in its own process group: no synchronous I/O on the extension
// host. A timeout or `signal` kills the group. Resolves { code, stdout, stderr, timedOut, aborted, missing } and never
// rejects, so a tool that cannot run is a message in the view rather than an exception.
const { spawn } = require('node:child_process');

const MAX_OUTPUT = 32 * 1024 * 1024;

function killGroup(child) {
	try {
		process.kill(-child.pid, 'SIGKILL');
	} catch {
		try {
			child.kill('SIGKILL');
		} catch {}
	}
}

function capture(file, args, { cwd, input, timeoutMs = 30000, signal, maxOutput = MAX_OUTPUT } = {}) {
	return new Promise(resolve => {
		if (signal?.aborted) {
			resolve({ code: null, stdout: '', stderr: '', aborted: true });
			return;
		}
		let child;
		try {
			child = spawn(file, args, { cwd, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached: true });
		} catch (error) {
			resolve({ code: null, stdout: '', stderr: String(error.message), missing: error.code === 'ENOENT' });
			return;
		}
		if (input !== undefined) {
			child.stdin.on('error', () => {});
			child.stdin.end(input);
		}
		const out = [];
		const err = [];
		const sizes = [0, 0];
		let truncated = false;
		const collect = (chunks, index) => chunk => {
			if (sizes[index] < maxOutput) {
				chunks.push(chunk);
				sizes[index] += chunk.length;
			} else if (index === 0) {
				truncated = true;
			}
		};
		child.stdout.on('data', collect(out, 0));
		child.stderr.on('data', collect(err, 1));
		let timedOut = false;
		let aborted = false;
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup(child);
		}, timeoutMs);
		const onAbort = () => {
			aborted = true;
			killGroup(child);
		};
		signal?.addEventListener('abort', onAbort, { once: true });
		let done = false;
		const finish = (code, missing, message) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: message ?? Buffer.concat(err).toString('utf8'), timedOut, aborted, missing, truncated });
		};
		child.on('error', error => finish(null, error.code === 'ENOENT', String(error.message)));
		child.on('close', code => finish(timedOut || aborted ? null : code, false));
	});
}

/** The first non-empty line of a failed run, for a message. */
function failure(result) {
	if (result.timedOut) return 'Timed out';
	if (result.missing) return 'Not found';
	if (result.aborted) return 'Cancelled';
	return `${result.stderr || result.stdout}`.split('\n').map(line => line.trim()).find(Boolean) ?? `Exited with code ${result.code}`;
}

module.exports = { capture, failure };
