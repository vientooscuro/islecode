'use strict';
const { execFile } = require('child_process');

// A repository's configuration can name a program for git to run; these commands need none.
const run = (root, args) => new Promise(resolve => {
	execFile('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: root, timeout: 5000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } },
		(error, stdout) => resolve(error ? '' : stdout));
});

const tracked = async (root, paths) => (await run(root, ['ls-files', '-z', '--', ...paths])).split('\0').filter(Boolean);
const hooksPath = async root => (await run(root, ['config', '--get', 'core.hooksPath'])).replace(/\r?\n$/, '');

module.exports = { tracked, hooksPath };
