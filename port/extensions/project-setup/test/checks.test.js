'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { dependencyFindings } = require('../lib/dependencies');
const { variableFindings, envNames, codeReads, addToEnv } = require('../lib/variables');
const { serviceFindings, parseCompose, readCompose } = require('../lib/services');
const { createGit } = require('../lib/run');
const { report } = require('../lib/report');
const repo = require('./repo');

test.after(repo.clean);
const git = createGit(undefined, repo.env);
const ids = list => list.map(f => f.id.split(':').slice(0, 2).join(':'));

test('dependencies: absent, behind the lockfile, two lockfiles', async () => {
	const manifest = '{"packageManager":"pnpm@9.0.0","dependencies":{"a":"1"}}';
	let found = await dependencyFindings({ root: repo.folder({ 'package.json': manifest, 'package-lock.json': '{}', 'yarn.lock': '' }), env: {} });
	assert.deepStrictEqual(ids(found), ['deps:locks', 'deps:js']);
	assert.strictEqual(found[1].action.command, 'pnpm install');

	const lock = version => JSON.stringify({ packages: { '': {}, 'node_modules/a': { version }, 'node_modules/fsevents': { version: '1', optional: true } } });
	const root = repo.folder({ 'package.json': '{"dependencies":{"a":"1"}}', 'package-lock.json': lock('2.0.0'), 'node_modules/.package-lock.json': lock('1.0.0') });
	found = await dependencyFindings({ root, env: {} });
	assert.deepStrictEqual(found[0].items, [{ label: 'a', description: '1.0.0 installed, 2.0.0 locked' }]);
	repo.write(root, { 'node_modules/.package-lock.json': lock('2.0.0') });
	assert.deepStrictEqual(await dependencyFindings({ root, env: {} }), []);
});

test('dependencies of Python, CocoaPods, Composer and Go vendor', async () => {
	const root = repo.folder({ 'requirements.txt': 'x', Podfile: '', 'Podfile.lock': 'a', 'Pods/Manifest.lock': 'b', 'composer.json': '{"require":{"a/b":"1"}}', 'go.mod': 'module m\nrequire (\n\texample.org/a v1.2.0\n)\n', 'vendor/modules.txt': '# example.org/a v1.1.0\n' });
	assert.deepStrictEqual(ids(await dependencyFindings({ root, env: {} })), ['deps:py', 'deps:pods', 'deps:php', 'deps:go']);
});

test('variables: names only, missing, undocumented and tracked', async () => {
	assert.deepStrictEqual(envNames('A=1\nexport B="x\nC=2\n"\n# D=1\nE=\n'), ['A', 'B', 'E']);
	assert.deepStrictEqual(codeReads('a(process.env.ONE)\nconst { TWO, THREE: t = 1 } = process.env;\nos.environ["FOUR"]\nstd::env::var("FIVE")\nENV.fetch(\'SIX\')\nimport.meta.env.SEVEN'), [['ONE', 1], ['TWO', 2], ['THREE', 2], ['FOUR', 3], ['FIVE', 4], ['SIX', 5], ['SEVEN', 6]]);
	const root = repo.repository({ '.env.example': 'API_KEY=\nDB_URL=postgres://secret\n', '.env': 'API_KEY=hunter2\n', 'src/a.js': 'process.env.UNSEEN; process.env.API_KEY; process.env.HOME' });
	const found = await variableFindings({ root, env: {}, git });
	assert.deepStrictEqual(ids(found), ['env:missing', 'env:undocumented', 'env:tracked']);
	assert.deepStrictEqual(found[0].action.names, ['DB_URL']);
	assert.deepStrictEqual(found[1].items.map(i => `${i.label} ${i.description}`), ['UNSEEN src/a.js:1']);
	assert.ok(!/hunter2|secret/.test(JSON.stringify(found) + report('x', found)));
	await addToEnv(root, found[0].action.names);
	assert.strictEqual(fs.readFileSync(path.join(root, '.env'), 'utf8'), 'API_KEY=hunter2\nDB_URL=\n');
});

test('.env is not written through a link that leaves the folder', async () => {
	const away = repo.folder({ env: 'A=1\n' });
	const root = repo.folder();
	fs.symlinkSync(path.join(away, 'env'), path.join(root, '.env'));
	await assert.rejects(addToEnv(root, ['B']));
	assert.strictEqual(fs.readFileSync(path.join(away, 'env'), 'utf8'), 'A=1\n');
});

const COMPOSE = `services:
  db:
    image: postgres
    ports:
      - "\${DB_PORT:-5432}:5432"
    environment:
      POSTGRES_PASSWORD: x
  cache:
    ports: ["127.0.0.1:6379:6379"]
  web:
    ports:
      - target: 80
        published: "8080"
  tools:
    profiles: [dev]
volumes:
  data:
`;

test('compose services, their ports and environment names', () => {
	assert.deepStrictEqual(parseCompose(COMPOSE).map(s => [s.name, s.ports, s.env, s.optional]), [
		['db', [5432], ['POSTGRES_PASSWORD'], false], ['cache', [6379], [], false], ['web', [8080], [], false], ['tools', [], [], true],
	]);
});

test('Docker down, services down and a taken port', async () => {
	const root = repo.folder({ 'compose.yaml': COMPOSE, 'package.json': '{"scripts":{"dev":"vite --port 3000"}}' });
	const compose = await readCompose(root);
	const chain = repo.toolchain({ docker: '1' });
	const answer = stdout => ({ ok: true, stdout, stderr: '' });
	const runner = docker => async (file, args) => {
		if (file === 'lsof') {
			if (args.includes('cwd')) {
				return answer('p9\nn/elsewhere\n');
			}
			return answer(args[1] === '-iTCP:3000' ? 'p9\ncnode\n' : '');
		}
		return args[0] === 'info' ? (docker ? answer('27.0\n') : { ok: false, stdout: '', stderr: '' }) : answer(args.includes('-a') || args.some(a => a.startsWith('publish')) ? '' : 'db\n');
	};
	const context = { root, trusted: true, toolchain: chain, env: {}, compose };
	let found = await serviceFindings({ ...context, runner: runner(false) });
	assert.deepStrictEqual(found.map(f => f.title), ['Docker is not running', 'Port 3000 is taken by node']);
	found = await serviceFindings({ ...context, runner: runner(true) });
	assert.deepStrictEqual(found.map(f => f.title), ['2 services not running', 'Port 3000 is taken by node']);
	assert.strictEqual(found[0].action.command, 'docker compose up -d cache web');
	assert.deepStrictEqual(await serviceFindings({ ...context, trusted: false, runner: () => assert.fail('untrusted') }), []);
});
