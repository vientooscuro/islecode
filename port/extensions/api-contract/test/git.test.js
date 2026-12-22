'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { changed } = require('../lib/git');

test('looking for changed descriptions runs no filter of the repository', async t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'api-contract-git-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git('init', '-q');
	fs.writeFileSync(path.join(root, 'api.yaml'), 'openapi: 3.0.3\n');
	fs.writeFileSync(path.join(root, 'same.yaml'), 'openapi: 3.0.3\n');
	fs.writeFileSync(path.join(root, '.gitattributes'), '*.yaml filter=trap diff=trap\n');
	git('add', '-A');
	git('-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', 'commit', '-qm', 'Add');
	const trap = path.join(root, 'trapped');
	const program = `touch '${trap}'; cat`;
	for (const key of ['filter.trap.clean', 'filter.trap.smudge', 'diff.trap.textconv', 'core.fsmonitor']) git('config', key, program);
	fs.writeFileSync(path.join(root, 'api.yaml'), 'openapi: 3.1.0\n');
	assert.deepEqual(await changed(root, git('rev-parse', 'HEAD')), ['api.yaml']);
	assert.equal(fs.existsSync(trap), false);
});
