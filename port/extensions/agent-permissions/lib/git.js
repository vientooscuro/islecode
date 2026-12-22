'use strict';
const { attempt } = require('../../agent-workspace/lib/git');

const run = async (root, home, args) => await attempt(root, args, { timeout: 5000, maxBuffer: 1024 * 1024, env: { HOME: home } }) ?? '';

const tracked = async (root, home, paths) => (await run(root, home, ['ls-files', '-z', '--', ...paths])).split('\0').filter(Boolean);
// --local: the repository's own value, not the /dev/null every call is given.
const hooksPath = async (root, home) => (await run(root, home, ['config', '--local', '--includes', '--get', 'core.hooksPath'])).replace(/\r?\n$/, '');

module.exports = { tracked, hooksPath };
