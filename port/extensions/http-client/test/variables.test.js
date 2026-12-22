'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { Resolver, jsonPath, mask } = require('../lib/variables');
const files = require('../lib/files');
const { parse } = require('../lib/parser');
const { problems } = require('../lib/language');
const { prepare } = require('../lib/prepare');
const { notify } = require('../../agent-workspace/lib/notify');

const resolver = (extra = {}) => new Resolver({
	file: [], line: 0, environment: new Map(), responses: new Map(), requestNames: new Set(), dotenv: () => undefined, now: () => 1_700_000_000_000, ...extra,
});
const scratch = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'http-client-')));

test('file variables win over the environment and expand one another', () => {
	const found = resolver({
		file: [{ name: 'base', value: 'https://{{host}}/v1', line: 0 }],
		environment: new Map([['host', { value: 'example.test', source: 'env' }], ['base', { value: 'no' }]]),
		line: 3,
	}).expand('{{base}}/a {{ missing }}');
	assert.equal(found.value, 'https://example.test/v1/a {{ missing }}');
	assert.deepEqual(found.errors, ['missing is not defined.']);
});

test('a variable that refers to itself ends', () => {
	const found = resolver({ file: [{ name: 'a', value: '{{a}}{{a}}', line: 0 }] }).expand('{{a}}');
	assert.ok(found.errors.length);
});

test('dynamic variables', () => {
	const one = resolver({ dotenv: name => (name === 'KEY' ? 'k3y' : undefined) });
	assert.match(one.expand('{{$uuid}}').value, /^[0-9a-f-]{36}$/);
	assert.equal(one.expand('{{$timestamp}}').value, '1700000000');
	assert.equal(one.expand('{{$randomInt 5 6}}').value, '5');
	assert.equal(one.expand('{{$random.integer(7, 8)}}').value, '7');
	assert.deepEqual(one.expand('{{$dotenv KEY}}').secrets, ['k3y']);
	assert.equal(one.expand('{{$processEnv HOME}}').errors.length, 1);
	assert.equal(one.expand('{{$randomInt 9 1}}').errors.length, 1);
});

test('references read the last response and never expand what a server sent', () => {
	const responses = new Map([['login', { headers: [['X-Token', 'h1']], body: () => '{"token":"{{$dotenv KEY}}","items":[{"id":1},{"id":2}],"a b":{"c":true}}' }]]);
	const one = resolver({ responses, requestNames: new Set(['login', 'other']), dotenv: () => 'leak' });
	assert.equal(one.expand('{{login.response.body.$.token}}').value, '{{$dotenv KEY}}');
	assert.equal(one.expand('{{login.response.headers.x-token}}').value, 'h1');
	assert.equal(one.expand('{{login.response.body.$.items[-1].id}}').value, '2');
	assert.equal(one.expand('{{login.response.body.$.items[*].id}}').value, '[1,2]');
	assert.equal(one.expand('{{login.response.body.$[\'a b\'].c}}').value, 'true');
	assert.match(one.expand('{{other.response.body.$.a}}').errors[0], /Send the request other first/);
	assert.match(one.expand('{{nobody.response.body.$.a}}').errors[0], /No request in this file/);
	assert.equal(jsonPath({ a: 1 }, '$.__proto__'), undefined);
	// A file variable built on a reference does not expand the response either.
	const through = resolver({ responses, requestNames: new Set(['login']), dotenv: () => 'leak', file: [{ name: 't', value: '{{login.response.body.$.token}}', line: 0 }] });
	assert.equal(through.expand('{{t}}').value, '{{$dotenv KEY}}');
});

test('environment files: shared, nearer and private values win, and secrets are marked', () => {
	const root = scratch();
	fs.mkdirSync(path.join(root, 'api'));
	fs.writeFileSync(path.join(root, files.ENV_FILE), JSON.stringify({ $shared: { v: '1' }, dev: { host: 'root', far: 'yes', port: 8080, nested: {} }, prod: { host: 'p' } }));
	fs.writeFileSync(path.join(root, 'api', files.ENV_FILE), JSON.stringify({ dev: { host: 'near' } }));
	fs.writeFileSync(path.join(root, 'api', files.PRIVATE_ENV_FILE), JSON.stringify({ dev: { password: 'hunter2' } }));
	const loaded = files.loadEnvironments(path.join(root, 'api'), [root]);
	assert.deepEqual(loaded.names, ['dev', 'prod']);
	const values = loaded.values('dev');
	assert.deepEqual([...values].map(([name, item]) => [name, item.value, item.secret]), [
		['v', '1', false], ['host', 'near', false], ['far', 'yes', false], ['port', '8080', false], ['password', 'hunter2', true],
	]);
	assert.equal(loaded.privateFiles.length, 1);
	assert.equal(mask('a hunter2 b', ['hunter2']), 'a •••••• b');
	fs.writeFileSync(path.join(root, files.ENV_FILE), '{ "dev": { "secret": hunter3 } }');
	const broken = files.loadEnvironments(root, [root]);
	assert.deepEqual(broken.errors, [`${files.ENV_FILE} is not valid JSON.`]);
	fs.rmSync(root, { recursive: true, force: true });
});

test('.env is read from the chain, and a link out of the workspace is not', { skip: process.platform === 'win32' }, async () => {
	const root = scratch();
	const outside = scratch();
	fs.writeFileSync(path.join(outside, 'secret'), 'KEY=out\n');
	fs.writeFileSync(path.join(root, '.env'), '# c\nexport A="x y" # z\nB=plain # note\n');
	assert.equal(files.dotenv(root, [root], 'A'), 'x y');
	assert.equal(files.dotenv(root, [root], 'B'), 'plain');
	fs.mkdirSync(path.join(root, 'sub'));
	fs.symlinkSync(path.join(outside, 'secret'), path.join(root, 'sub', '.env'));
	assert.equal(files.dotenv(path.join(root, 'sub'), [root], 'KEY'), undefined);

	// A body file that leads outside needs the person's yes.
	const [request] = parse('POST http://a.test/\n\n< ./link\n').requests;
	fs.symlinkSync(path.join(outside, 'secret'), path.join(root, 'link'));
	const asked = [];
	const options = { directory: root, roots: [root], confirmOutside: async (...paths) => (asked.push(paths), false) };
	await assert.rejects(prepare(request, resolver(), options), /outside the workspace/);
	// The person sees where the link leads, and the link's own path.
	assert.deepEqual(asked, [[path.join(outside, 'secret'), path.join(root, 'link')]]);
	const made = await prepare(request, resolver(), { ...options, confirmOutside: async () => true });
	assert.equal(String(made.body), 'KEY=out\n');
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(outside, { recursive: true, force: true });
});

test('the private file not ignored by Git is found, and .gitignore mends it', async () => {
	const root = scratch();
	childProcess.execFileSync('git', ['init', '-q', root]);
	const file = path.join(root, files.PRIVATE_ENV_FILE);
	fs.writeFileSync(file, '{}');
	assert.equal(await files.gitState(file), 'unignored');
	fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules');
	files.addToGitignore(file, [root]);
	assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), `node_modules\n${files.PRIVATE_ENV_FILE}\n`);
	assert.equal(await files.gitState(file), 'ignored');
	childProcess.execFileSync('git', ['-C', root, 'add', '-f', files.PRIVATE_ENV_FILE]);
	assert.equal(await files.gitState(file), 'tracked');
	fs.rmSync(root, { recursive: true, force: true });
});

test('git is taken by an absolute path only', { skip: process.platform === 'win32' }, () => {
	const root = scratch();
	fs.writeFileSync(path.join(root, 'git'), '', { mode: 0o755 });
	assert.equal(files.findGit(undefined, `.${path.delimiter}bin`), undefined);
	assert.equal(files.findGit('git', root), path.join(root, 'git'));
	assert.equal(files.findGit(path.join(root, 'git'), ''), path.join(root, 'git'));
	fs.rmSync(root, { recursive: true, force: true });
});

test('a notification carries no link, control or bidi characters from a file', () => {
	const shown = [];
	const window = { showErrorMessage: (...args) => shown.push(args) };
	notify(window, 'Error', 'a [run](command:x) \u202eb\nc', { modal: true, detail: ['/tmp/a\nb', 'end'] }, 'OK');
	assert.deepEqual(shown, [['a [run] (command:x) \\u{202e}b c', { modal: true, detail: '/tmp/a\\u{a}b\n\nend' }, 'OK']]);
});

test('diagnostics: undefined variables and unsent references', () => {
	const model = parse('@a = 1\n### x\n# @name x\nGET http://{{a}}/{{nope}}/{{x.response.body.$.id}}\n# {{ignored}}\n');
	const found = problems(model, () => resolver({ file: model.variables, requestNames: new Set(['x']), line: 3 }));
	assert.deepEqual(found.map(item => [item.line, item.message]), [[3, 'nope is not defined.']]);
});
