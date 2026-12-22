'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { declared } = require('../lib/declared');
const { toolFindings } = require('../lib/tools');
const { createToolchain } = require('../lib/toolchain');
const repo = require('./repo');

test.after(repo.clean);

const findings = async (files, chain, trusted = true) => {
	const root = repo.folder(files);
	return toolFindings(await declared(root), { root, toolchain: chain, trusted });
};

test('every file that declares a version is read with its line', async () => {
	const root = repo.folder({
		'.nvmrc': 'v20\n', '.tool-versions': '# tools\ngolang 1.22.1\n', 'mise.toml': '[env]\nnode = "1"\n[tools]\nruby = "3.2"\n',
		'pyproject.toml': '[project]\nrequires-python = ">=3.11"\n', 'rust-toolchain.toml': '[toolchain]\nchannel = "1.79"\n', '.java-version': 'temurin-21.0.1\n',
		'global.json': '{"sdk":{"version":"8.0.100"}}', Gemfile: 'ruby "~> 3.2"\n', 'Dockerfile': 'FROM node:18-alpine AS build\n', '.xcode-version': '15.4',
		'package.json': '{\n"engines": {"node": ">=20"},\n"packageManager": "pnpm@9.1.0"\n}',
	});
	const list = await declared(root);
	assert.deepStrictEqual(list.map(d => `${d.tool}:${d.spec}:${d.file}:${d.line}`).sort(), [
		'dotnet:8.0.100:global.json:1', 'go:1.22.1:.tool-versions:2', 'java:temurin-21.0.1:.java-version:1', 'node:18:Dockerfile:1', 'node:>=20:package.json:2', 'node:v20:.nvmrc:1',
		'pnpm:9.1.0:package.json:3', 'python:>=3.11:pyproject.toml:2', 'ruby:3.2:mise.toml:4', 'ruby:~> 3.2:Gemfile:1', 'rust:1.79:rust-toolchain.toml:2', 'xcode:15.4:.xcode-version:1',
	]);
});

test('the wrong version names the file that asks and offers the manager that has it', async () => {
	const [found] = await findings({ '.nvmrc': '20\n' }, repo.toolchain({ node: '18.19.0' }, { managers: [{ name: 'nvm', versions: [[20, 11, 1]] }] }));
	assert.strictEqual(found.title, 'Node 18.19.0, .nvmrc wants 20');
	assert.strictEqual(found.severity, 'error');
	assert.deepStrictEqual(found.action, { kind: 'terminal', command: 'nvm use 20' });
});

test('the manager the file belongs to comes first, and no command writes project files', async () => {
	const managers = [{ name: 'mise', versions: [[20, 11, 1]] }, { name: 'nvm', versions: [] }];
	const [nvmrc] = await findings({ '.nvmrc': '20\n' }, repo.toolchain({ node: '18.0.0' }, { managers }));
	assert.strictEqual(nvmrc.action.command, 'nvm install 20');
	const [other] = await findings({ '.node-version': '20\n' }, repo.toolchain({ node: '18.0.0' }, { managers: managers.slice(0, 1) }));
	assert.strictEqual(other.action.command, 'mise shell node@20');
});

test('uv brings its own Python', async () => {
	assert.deepStrictEqual(await findings({ '.python-version': '3.12\n', 'uv.lock': '' }, repo.toolchain({ python: '3.9.0', uv: '1' })), []);
});

test('a shell hook that switches on cd is not a problem', async () => {
	const chain = repo.toolchain({ node: '18.19.0' }, { managers: [{ name: 'fnm', versions: [[20, 11, 1]] }], onCd: true });
	assert.deepStrictEqual(await findings({ '.nvmrc': '20\n' }, chain), []);
});

test('files that disagree, and a tool that is missing', async () => {
	const found = await findings({ '.nvmrc': '20', Dockerfile: 'FROM node:18\n', 'go.mod': 'module x\ngo 1.22\n' }, repo.toolchain({ node: '20.1.0' }));
	assert.deepStrictEqual(found.map(f => f.title).sort(), ['Go is not on the PATH', 'Node versions disagree']);
});

test('an untrusted workspace runs no probe', async () => {
	const calls = [];
	const found = await findings({ '.nvmrc': '20', 'package.json': '{}' }, repo.toolchain({ node: '18.0.0' }, { calls }), false);
	assert.deepStrictEqual([found, calls], [[], []]);
});

test('a program inside the workspace is never found or run', async () => {
	const outside = repo.folder({ 'bin/node': '#!/bin/sh\necho v18.0.0\n' });
	const root = repo.folder({ 'node_modules/.bin/node': '#!/bin/sh\ntouch ran\n' });
	fs.chmodSync(path.join(root, 'node_modules/.bin/node'), 0o755);
	fs.chmodSync(path.join(outside, 'bin/node'), 0o755);
	const PATH = [path.join(root, 'node_modules/.bin'), '.', path.join(outside, 'bin')].join(path.delimiter);
	const probe = await createToolchain({ env: { PATH }, home: repo.home }).probe('node', root);
	assert.strictEqual(probe.path, path.join(outside, 'bin/node'));
	assert.deepStrictEqual(probe.version, [18, 0, 0]);
	assert.ok(!fs.existsSync(path.join(root, 'ran')));
});

test('a shim runs in the project folder, a package manager never does', async () => {
	const home = repo.folder({ '.pyenv/shims/python3': '', '.volta/bin/yarn': '' });
	for (const file of ['.pyenv/shims/python3', '.volta/bin/yarn']) {
		fs.chmodSync(path.join(home, file), 0o755);
	}
	const root = repo.folder();
	const cwds = [];
	const runner = async (file, args, { cwd }) => (cwds.push(cwd), { ok: true, stdout: '1.2.3', stderr: '' });
	const chain = createToolchain({ env: { PATH: [path.join(home, '.pyenv/shims'), path.join(home, '.volta/bin')].join(':') }, home, runner, neutral: '/neutral' });
	await chain.probe('python', root);
	await chain.probe('yarn', root);
	assert.deepStrictEqual(cwds, [root, '/neutral']);
});
