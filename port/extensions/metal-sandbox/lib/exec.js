'use strict';
const { spawn } = require('node:child_process');

const MAX_OUTPUT = 4 * 1024 * 1024;

function killGroup(child) {
	try {
		process.kill(-child.pid, 'SIGKILL');
	} catch {
		try {
			child.kill('SIGKILL');
		} catch {}
	}
}

/**
 * Runs a tool with an argument array (never a shell) in its own process group, capturing up to 4 MiB a stream. A
 * timeout or `signal` kills the group. Resolves { code, stdout, stderr, timedOut, aborted }; never rejects.
 */
function run(file, args, { cwd, signal, timeoutMs = 120000 } = {}) {
	return new Promise(resolve => {
		if (signal?.aborted) {
			resolve({ code: null, stdout: '', stderr: '', aborted: true });
			return;
		}
		let child;
		try {
			child = spawn(file, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
		} catch (error) {
			resolve({ code: null, stdout: '', stderr: String(error.message) });
			return;
		}
		const out = [];
		const err = [];
		const sizes = [0, 0];
		const collect = (chunks, index) => chunk => {
			if (sizes[index] < MAX_OUTPUT) {
				chunks.push(chunk);
				sizes[index] += chunk.length;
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
		const finish = (code, message) => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: message ?? Buffer.concat(err).toString('utf8'), timedOut, aborted });
		};
		child.on('error', error => finish(null, String(error.message)));
		child.on('close', code => finish(timedOut || aborted ? null : code));
	});
}

module.exports = { run };
