'use strict';
// Real repositories in temporary folders.
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The code under test inherits these too, so no one's own configuration reaches a test.
Object.assign(process.env, { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' });
const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) {
	delete env[name];
}

const sh = (cwd, ...args) => childProcess.execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function write(dir, file, text) {
	fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
	fs.writeFileSync(path.join(dir, file), text);
}

function commit(dir, file, text) {
	write(dir, file, text);
	sh(dir, 'add', '-A');
	sh(dir, 'commit', '-q', '-m', file);
}

function repository() {
	const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'secret-guard-')));
	const root = path.join(top, 'my repo é');
	fs.mkdirSync(root);
	sh(root, 'init', '-q', '-b', 'main');
	return { top, root, remove: () => fs.rmSync(top, { recursive: true, force: true }) };
}

module.exports = { sh, write, commit, repository };
