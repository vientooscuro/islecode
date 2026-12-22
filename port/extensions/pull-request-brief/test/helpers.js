'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };

function temporary(t) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brief-')));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const write = (root, files) => {
	for (const [name, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), content);
	}
};
const git = (root, ...args) => execFileSync('git', args, { cwd: root, env: ENV, encoding: 'utf8' });
const commit = (root, message, files) => {
	write(root, files);
	git(root, 'add', '-A');
	git(root, 'commit', '-qm', message);
};

module.exports = { temporary, write, git, commit };
