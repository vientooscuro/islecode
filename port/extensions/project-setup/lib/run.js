'use strict';
// Child processes: no shell, a timeout, bounded output, cancellable; a failure is a result, not an exception.
const childProcess = require('child_process');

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

// A repository's own configuration must not run anything.
const gitFlags = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit'];
const gitEnv = env => ({ ...env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });

const createGit = (runner = run, env = process.env) => (cwd, args, options) =>
	runner('git', [...gitFlags, ...args], { cwd, env: gitEnv(env), timeout: 10_000, maxBuffer: 4 * 1024 * 1024, ...options });

module.exports = { run, createGit };
