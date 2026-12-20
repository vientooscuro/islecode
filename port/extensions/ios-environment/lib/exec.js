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
 * Runs a tool with an argument array (never a shell) in its own process group and captures its output, up to 4 MiB a
 * stream. A timeout or `signal` kills the group. Resolves { code, stdout, stderr, timedOut, aborted, missing }; never
 * rejects, so a probe that cannot run is a verdict rather than an exception.
 */
function capture(file, args, { cwd, env, timeoutMs = 15000, signal } = {}) {
	return new Promise(resolve => {
		if (signal?.aborted) {
			resolve({ code: null, stdout: '', stderr: '', aborted: true });
			return;
		}
		let child;
		try {
			child = spawn(file, args, { cwd, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
		} catch (error) {
			resolve({ code: null, stdout: '', stderr: String(error.message), missing: error.code === 'ENOENT' });
			return;
		}
		const out = [];
		const err = [];
		let sizes = [0, 0];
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
		const finish = (code, missing, message) => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: message ?? Buffer.concat(err).toString('utf8'), timedOut, aborted, missing });
		};
		child.on('error', error => finish(null, error.code === 'ENOENT', String(error.message)));
		child.on('close', code => finish(timedOut || aborted ? null : code, false));
	});
}

/** The first non-empty line of a failed run, for a check's details. */
function firstError(result) {
	if (result.timedOut) return 'Timed out';
	if (result.missing) return 'Not found';
	return `${result.stderr || result.stdout}`.split('\n').map(line => line.trim()).find(Boolean);
}

module.exports = { capture, firstError };
