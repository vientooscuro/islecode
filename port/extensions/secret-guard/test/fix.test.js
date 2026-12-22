'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sh, write, commit, repository } = require('./repo');
const { scan } = require('../lib/detect');
const { moveToEnv, placeholder } = require('../lib/fix');
const { addToEnv } = require('../lib/env');
const f = require('./fake');

const value = f.noise(32);
const split = text => text.split('\n').map((line, i) => ({ line: i, text: line }));

function apply(lines, edits) {
	const out = [...lines];
	for (const { line, start, end, text } of [...edits].sort((a, b) => b.line - a.line || b.start - a.start)) {
		out[line] = out[line].slice(0, start) + text + out[line].slice(end);
	}
	return out.join('\n');
}

function moved(file, source) {
	const [finding] = scan(split(source), file);
	assert.ok(finding, file);
	const plan = moveToEnv(source.split('\n'), file, finding);
	return plan.reason ? plan : { ...plan, text: apply(source.split('\n'), plan.edits) };
}

test('each language gets its own reference', () => {
	for (const [file, source, expected] of [
		['a.ts', `const apiKey = "${value}";`, 'const apiKey = process.env.API_KEY;'],
		['a.py', `import sys\nAPI_TOKEN = "${value}"`, 'import os\nimport sys\nAPI_TOKEN = os.environ["API_TOKEN"]'],
		['a.go', `package main\n\nconst apiKey = "${value}"`, 'package main\n\nimport "os"\n\nvar apiKey = os.Getenv("API_KEY")'],
		['a.rs', `let api_key = "${value}".to_string();`, 'let api_key = std::env::var("API_KEY").expect("API_KEY is not set");'],
		['a.rb', `api_key = '${value}'`, 'api_key = ENV.fetch("API_KEY")'],
		['a.php', `$apiKey = '${value}';`, "$apiKey = getenv('API_KEY');"],
		['a.sh', `export API_KEY=${value}`, 'export API_KEY="${API_KEY}"'],
		['compose.yaml', `      API_KEY: ${value}`, '      API_KEY: ${API_KEY}'],
	]) {
		const plan = moved(file, source);
		assert.equal(plan.text, expected, file);
		assert.equal(plan.value, value, file);
	}
});

test('the whole string moves when the secret is a part of it', () => {
	const url = `postgres://app:${f.password()}@db.internal.io/app`;
	const plan = moved('a.js', `const databaseUrl = "${url}";`);
	assert.equal(plan.text, 'const databaseUrl = process.env.DATABASE_URL;');
	assert.equal(plan.value, url);
});

test('no rewrite where none is safe', () => {
	assert.ok(moved('a.rs', `const API_KEY: &str = "${value}";`).reason);
	assert.ok(moved('a.md', `api_key = "${value}"`).reason);
	assert.ok(moved('app.yaml', `api_key: ${value}`).reason);
});

test('a placeholder replaces the value alone', () => {
	const source = `const clientSecret = "${value}";`;
	const [finding] = scan(split(source), 'a.js');
	assert.equal(apply([source], placeholder([source], 'a.js', finding)), 'const clientSecret = "YOUR_CLIENT_SECRET";');
});

test('.env gets the value, .env.example only the name, and Git ignores .env', async t => {
	const repo = repository();
	t.after(repo.remove);
	const { root } = repo;
	const read = file => fs.readFileSync(path.join(root, file), 'utf8');
	assert.equal(await addToEnv(root, 'API_KEY', value), 'API_KEY');
	assert.equal(await addToEnv(root, 'API_KEY', value), 'API_KEY');
	assert.equal(await addToEnv(root, 'API_KEY', `${value}2`), 'API_KEY_2');
	assert.equal(read('.env'), `API_KEY=${value}\nAPI_KEY_2=${value}2\n`);
	assert.equal(read('.env.example'), 'API_KEY=\nAPI_KEY_2=\n');
	assert.equal(read('.gitignore'), '.env\n');
	assert.match(sh(root, 'status', '--porcelain', '--ignored'), /!! \.env\n/);
});

test('a tracked .env refuses the move', async t => {
	const repo = repository();
	t.after(repo.remove);
	commit(repo.root, '.env', 'A=1\n');
	await assert.rejects(addToEnv(repo.root, 'API_KEY', value), /tracked/);
	assert.equal(fs.readFileSync(path.join(repo.root, '.env'), 'utf8'), 'A=1\n');
});
