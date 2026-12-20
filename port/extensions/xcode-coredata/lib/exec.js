'use strict';
// Runs a program with an argument array, never through a shell, with a time limit and bounded output.
const { spawn } = require('node:child_process');

const XCRUN = '/usr/bin/xcrun';

function capture(program, args, { timeoutMs = 60000, maxBytes = 4 * 1024 * 1024, cwd, env } = {}) {
	return new Promise(resolve => {
		let stdout = '';
		let stderr = '';
		let settled = false;
		const child = spawn(program, args, { cwd, env: env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
		const done = result => {
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				resolve({ stdout, stderr, ...result });
			}
		};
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

module.exports = { capture, XCRUN };
