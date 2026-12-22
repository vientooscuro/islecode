'use strict';
// Child processes: no shell, a timeout, bounded output, cancellable; a failure is a result, not an exception.
const childProcess = require('child_process');
const hardened = require('../../agent-workspace/lib/git');

function run(command, args, { cwd, env, timeout = 5000, signal, maxBuffer = 1024 * 1024 } = {}) {
	return new Promise(resolve => {
		const done = (error, stdout = '', stderr = '') => resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr), missing: error?.code === 'ENOENT', timedOut: !!error?.killed });
		try {
			const child = childProcess.execFile(command, args, { cwd, env, timeout, signal, maxBuffer, killSignal: 'SIGKILL', windowsHide: true }, done);
			child.stdin?.end();
		} catch (error) {
			done(error);
		}
	});
}

const createGit = (env = process.env) => (cwd, args, options) =>
	hardened.run(cwd, args, { env, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, ...options }).then(
		({ code, stdout, stderr }) => ({ ok: code === 0, stdout, stderr, missing: false, timedOut: false }),
		error => ({ ok: false, stdout: '', stderr: '', missing: error.code === 'ENOENT', timedOut: !!error.killed }));

module.exports = { run, createGit };
