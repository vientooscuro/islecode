'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { missingFiles, copyFiles, worktreeFindings } = require('../lib/worktree');
const { createGit } = require('../lib/run');
const repo = require('./repo');

test.after(repo.clean);
const git = createGit(undefined, repo.env);

function linked(files) {
	const main = repo.repository({ '.gitignore': '.env*\nconfig/\nnode_modules/\n*.log\nnotes.txt\nlinked\n', 'a.txt': 'a' });
	const top = path.join(repo.folder(), 'wt');
	repo.git(main, 'worktree', 'add', '-q', '-b', 'feature', top);
	repo.write(main, files);
	return { main, top };
}

test('the ignored local files of the main worktree are listed and copied', async () => {
	const { main, top } = linked({ '.env': 'A=1', '.env.local': 'B=2', 'config/local.json': '{}', 'notes.txt': 'n', 'debug.log': 'x', 'node_modules/a/index.js': '', '.env.test': 'main' });
	fs.symlinkSync('/etc/hosts', path.join(main, 'linked'));
	repo.write(top, { '.env.test': 'mine' });
	const result = await missingFiles(top, git);
	assert.deepStrictEqual(result.files.map(f => [f.path, f.recommended]), [['.env', true], ['.env.local', true], ['config/local.json', true], ['notes.txt', false]]);
	assert.ok(result.files.every(f => f.ignored), 'the branch ignores them too');
	const [found] = await worktreeFindings({ root: top, git });
	assert.strictEqual(found.title, '3 files missing from main');

	const { copied, failed } = await copyFiles(result, ['.env', 'config/local.json', '.env.test', 'linked', '../escape']);
	assert.deepStrictEqual(copied, ['.env', 'config/local.json']);
	assert.strictEqual(failed.length, 3);
	assert.strictEqual(fs.readFileSync(path.join(top, '.env'), 'utf8'), 'A=1');
	assert.strictEqual(fs.readFileSync(path.join(top, '.env.test'), 'utf8'), 'mine');
});

test('a folder that links out of the worktree receives nothing', async () => {
	const { main, top } = linked({ 'config/local.json': '{}' });
	const away = repo.folder();
	fs.symlinkSync(away, path.join(top, 'config'));
	const { failed } = await copyFiles({ main, top }, ['config/local.json']);
	assert.strictEqual(failed.length, 1);
	assert.deepStrictEqual(fs.readdirSync(away), []);
});

test('a file ignored by name inside its own folder is listed once', async () => {
	const main = repo.repository({ '.gitignore': 'config/local.json\n' });
	const top = path.join(repo.folder(), 'wt');
	repo.git(main, 'worktree', 'add', '-q', '-b', 'feature', top);
	repo.write(main, { 'config/local.json': '{}' });
	assert.deepStrictEqual((await missingFiles(top, git)).files.map(f => f.path), ['config/local.json']);
});

test('the main worktree has nothing to report', async () => {
	const { main } = linked({ '.env': 'A=1' });
	assert.strictEqual(await missingFiles(main, git), undefined);
});
