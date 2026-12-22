'use strict';
const { execFile } = require('child_process');

// A repository's configuration can name a program for git to run. Nothing here reads working tree content, so no
// clean filter runs; the rest is switched off.
const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=explicit'];

const run = (root, home, args) => new Promise(resolve => {
	execFile('git', [...SAFE, ...args], { cwd: root, timeout: 5000, maxBuffer: 1024 * 1024,
		env: { ...process.env, HOME: home, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } },
	(error, stdout) => resolve(error ? '' : stdout));
});

const tracked = async (root, home, paths) => (await run(root, home, ['ls-files', '-z', '--', ...paths])).split('\0').filter(Boolean);
// --local: the repository's own value, not the /dev/null passed above.
const hooksPath = async (root, home) => (await run(root, home, ['config', '--local', '--includes', '--get', 'core.hooksPath'])).replace(/\r?\n$/, '');

module.exports = { tracked, hooksPath };
