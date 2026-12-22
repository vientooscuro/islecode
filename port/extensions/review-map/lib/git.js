'use strict';
// git without a shell: bounded buffered output, or a stream of lines cut off at a byte limit.
const childProcess = require('node:child_process');
const { lineSplitter } = require('./patch');

// The index is left alone, so a running agent never meets its lock; no fsmonitor hook runs.
const BASE = ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false'];
const environment = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' });

function git(cwd, args, { signal, input, maxBuffer = 8 * 1024 * 1024, encoding = 'utf8', timeout = 30_000 } = {}) {
	return new Promise((resolve, reject) => {
		const child = childProcess.execFile('git', [...BASE, ...args], { cwd, env: environment(), signal, maxBuffer, encoding, timeout }, (error, stdout, stderr) => {
			if (error) {
				error.stderr = String(stderr);
				error.stdout = stdout;
				reject(error);
			} else {
				resolve(stdout);
			}
		});
		child.stdin.on('error', () => {});
		child.stdin.end(input);
	});
}

/** Feeds the output to `onLine`. Resolves `{ cut: true }` when `maxBytes` stopped it. */
function gitLines(cwd, args, onLine, { signal, maxBytes = 64 * 1024 * 1024, timeout = 60_000 } = {}) {
	return new Promise((resolve, reject) => {
		const child = childProcess.spawn('git', [...BASE, ...args], { cwd, env: environment(), signal, timeout, stdio: ['ignore', 'pipe', 'pipe'] });
		const lines = lineSplitter(onLine);
		let bytes = 0;
		let cut = false;
		let errors = '';
		child.stdout.on('data', chunk => {
			if (cut) {
				return;
			}
			bytes += chunk.length;
			lines.write(chunk);
			if (bytes > maxBytes) {
				cut = true;
				child.kill();
			}
		});
		child.stderr.on('data', chunk => {
			errors = (errors + chunk).slice(-4096);
		});
		child.on('error', reject);
		child.on('close', code => {
			lines.end();
			if (code === 0 || cut) {
				resolve({ cut });
			} else {
				reject(Object.assign(new Error(errors.trim() || 'git failed'), { stderr: errors }));
			}
		});
	});
}

module.exports = { git, gitLines };
