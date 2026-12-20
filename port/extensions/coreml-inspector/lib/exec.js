'use strict';
// Runs a program with an argument array, never through a shell, with a time limit, bounded output and an AbortSignal.
const { spawn } = require('node:child_process');

function capture(program, args, { timeoutMs = 60000, maxBytes = 4 * 1024 * 1024, cwd, env, signal } = {}) {
	return new Promise(resolve => {
		let stdout = '';
		let stderr = '';
		let settled = false;
		if (signal?.aborted) {
			resolve({ code: -1, stdout, stderr, aborted: true });
			return;
		}
		const child = spawn(program, args, { cwd, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
		const done = result => {
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				signal?.removeEventListener('abort', abort);
				resolve({ stdout, stderr, ...result });
			}
		};
		const abort = () => {
			child.kill('SIGKILL');
			done({ code: -1, aborted: true });
		};
		signal?.addEventListener('abort', abort, { once: true });
		const timer = setTimeout(() => {
			child.kill('SIGKILL');
			done({ code: -1, timedOut: true });
		}, timeoutMs);
		child.stdout.on('data', chunk => {
			if (stdout.length < maxBytes) {
				stdout += chunk.toString('utf8');
			}
		});
		child.stderr.on('data', chunk => {
			if (stderr.length < maxBytes) {
				stderr += chunk.toString('utf8');
			}
		});
		child.on('error', error => done({ code: -1, error: error.message }));
		child.on('close', code => done({ code }));
	});
}

/** The first line of a tool's output that names an error, else its last non-empty line. */
function errorLine(result) {
	const text = `${result.stderr ?? ''}\n${result.stdout ?? ''}`;
	const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
	return lines.find(line => /\berror\b/i.test(line)) ?? lines.at(-1) ?? result.error ?? (result.timedOut ? 'timed out' : `exit code ${result.code}`);
}

module.exports = { capture, errorLine };
