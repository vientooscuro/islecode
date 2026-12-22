'use strict';
const childProcess = require('child_process');

function environment() {
	// Optional locks off: reading a status must not rewrite the index, whose time is read as activity.
	const env = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
	for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE']) {
		delete env[name];
	}
	return env;
}

/** The exit code and output of git; rejects only when git did not run to an end. */
function run(cwd, args, { signal, input, timeout = 30_000, maxBuffer = 8 * 1024 * 1024 } = {}) {
	return new Promise((resolve, reject) => {
		const child = childProcess.execFile('git', args, { cwd, signal, timeout, maxBuffer, env: environment(), windowsHide: true }, (error, stdout, stderr) => {
			if (!error) {
				resolve({ code: 0, stdout, stderr });
			} else if (typeof error.code === 'number') {
				resolve({ code: error.code, stdout, stderr });
			} else {
				reject(error);
			}
		});
		if (input !== undefined) {
			child.stdin.on('error', () => {});
			child.stdin.end(input);
		}
	});
}

/** The output of a git command that has to succeed. */
async function git(cwd, args, options) {
	const { code, stdout, stderr } = await run(cwd, args, options);
	if (code !== 0) {
		throw new Error(stderr.trim() || `git ${args[0]} exited ${code}`);
	}
	return stdout;
}

module.exports = { git, run };
