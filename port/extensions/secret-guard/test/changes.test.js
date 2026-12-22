'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sh, write, commit, repository } = require('./repo');
const changes = require('../lib/changes');
const f = require('./fake');

const at = found => found.map(x => `${x.file}:${x.line}`).sort();

test('staged and working tree are told apart, and only added lines count', async t => {
	const repo = repository();
	t.after(repo.remove);
	const { root } = repo;
	commit(root, 'old.js', `const key = "${f.awsKey()}";\n`);
	write(root, 'a b é.js', `// one\nconst token = "${f.githubToken()}";\n`);
	sh(root, 'add', '-A');
	write(root, 'a b é.js', '// one\nconst token = process.env.TOKEN;\n');
	write(root, 'old.js', `const key = "${f.awsKey()}";\nconst next = "${f.stripeLive()}";\n`);
	write(root, 'new.txt', `${f.npmToken()}\n`);
	assert.deepEqual(at(await changes.staged(root)), ['a b é.js:1']);
	assert.deepEqual(at(await changes.working(root)), ['new.txt:0', 'old.js:1']);
});

test('a repository without commits, and untracked links out of it', async t => {
	const repo = repository();
	t.after(repo.remove);
	write(repo.top, 'outside.txt', `${f.githubToken()}\n`);
	fs.symlinkSync(path.join(repo.top, 'outside.txt'), path.join(repo.root, 'link.txt'));
	write(repo.root, 'a.txt', `${f.githubToken(3)}\n`);
	assert.deepEqual(at(await changes.working(repo.root)), ['a.txt:0']);
	sh(repo.root, 'add', 'a.txt');
	assert.deepEqual(at(await changes.staged(repo.root)), ['a.txt:0']);
});

test('a key is looked for on a remote by its body, and a failed search is unknown', async t => {
	const repo = repository();
	t.after(repo.remove);
	const { root } = repo;
	const pem = seed => ['-----BEGIN ' + 'PRIVATE KEY-----', f.noise(64, undefined, seed), f.noise(64, undefined, seed + 1), '-----END ' + 'PRIVATE KEY-----'].join('\n');
	commit(root, 'key.pem', `${pem(3)}\n`);
	sh(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
	assert.equal(await changes.onRemote(root, pem(3)), true);
	assert.equal(await changes.onRemote(root, pem(40)), false);
	const tree = sh(root, 'rev-parse', 'HEAD^{tree}').trim();
	fs.rmSync(path.join(root, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
	assert.equal(await changes.onRemote(root, pem(3)), undefined);
});

test('commits not pushed are scanned, and a value a remote holds is known', async t => {
	const repo = repository();
	t.after(repo.remove);
	const { root } = repo;
	const published = f.githubToken(5);
	commit(root, 'pushed.txt', `${published}\n`);
	sh(repo.top, 'init', '-q', '--bare', 'remote.git');
	sh(root, 'remote', 'add', 'origin', path.join(repo.top, 'remote.git'));
	sh(root, 'push', '-q', '-u', 'origin', 'main');
	const local = f.githubToken(9);
	commit(root, 'added.txt', `${local}\n`);
	commit(root, 'added.txt', 'gone\n');
	commit(root, 'again.txt', `${published}\n`);
	const result = await changes.unpushed(root);
	assert.equal(result.commits, 3);
	assert.deepEqual(at(result.found), ['added.txt:0', 'again.txt:0']);
	assert.match(result.found[0].commit.hash, /^[0-9a-f]{7,}$/);
	assert.equal(await changes.onRemote(root, published), true);
	assert.equal(await changes.onRemote(root, local), false);
});
