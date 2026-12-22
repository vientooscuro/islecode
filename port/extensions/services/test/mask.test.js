'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { maskCommand, plain } = require('../lib/mask');

test('secrets in a command line are masked', () => {
	// Assembled so that no scanner takes a fixture for a real key.
	const shaped = ['gh', 'p_', 'a1b2'.repeat(6)].join('');
	const cases = {
		'server --password hunter two --port 3000': 'server --password *** --port 3000',
		'server --api-key=abc123 -v': 'server --api-key=*** -v',
		'run DATABASE_URL=postgres://u:p@localhost/db start': 'run DATABASE_URL=*** start',
		'psql postgres://admin:hunter2@localhost:5432/app': 'psql postgres://***@localhost:5432/app',
		'open http://localhost:3000/?access_token=abc&page=2': 'open http://localhost:3000/?access_token=***&page=2',
		'curl -H Authorization: Bearer abc.def -v': 'curl -H Authorization: *** -v',
		'curl -u admin:hunter2 http://localhost': 'curl -u *** http://localhost',
		'mysql -uroot -phunter2': 'mysql -u*** -p***',
		[`node x.js ${shaped}`]: 'node x.js ***',
		[`node x.js --header=${'9f'.repeat(20)}`]: 'node x.js --header=***',
	};
	for (const [command, masked] of Object.entries(cases)) {
		assert.equal(maskCommand(command), masked, command);
	}
});

test('ordinary arguments stay readable', () => {
	for (const command of [
		'node /work/shop/node_modules/.bin/vite --port 5173 --host',
		'python manage.py runserver 0.0.0.0:8000',
		'postgres -D /opt/homebrew/var/postgresql@17',
		'ssh -N -L 5432:localhost:5432 example',
	]) {
		assert.equal(maskCommand(command), command);
	}
});

test('users, dashed values, pairs and userinfo are masked', () => {
	const cases = {
		'tool --user=admin:hunter2 -v': 'tool --user=*** -v',
		'tool -uadmin:hunter2': 'tool -u***',
		'curl --proxy-user admin:hunter2 -v': 'curl --proxy-user *** -v',
		'curl --proxy-user=admin:hunter2': 'curl --proxy-user=***',
		'server --password -hunter2 --port 3000': 'server --password *** --port 3000',
		'server --token= -abc': 'server --token= ***',
		'tool {"user":"a","password":"hunter2"}': 'tool {"user":"a","password":***',
		'tool {"password": "hunter two"}': 'tool {"password": ***',
		'tool "token" : hunter2': 'tool "token" ***',
		'tool password:hunter2': 'tool password:***',
		'tool --header=X-Api-Key:abc123': 'tool --header=X-Api-Key:***',
		'psql postgres://admin:pa/ss?w@localhost/app': 'psql postgres://***@localhost/app',
		'curl admin:hunter2@localhost:8080/x': 'curl ***@localhost:8080/x',
		'open http://localhost:3000/@vite/client': 'open http://localhost:3000/@vite/client',
	};
	for (const [command, masked] of Object.entries(cases)) {
		assert.equal(maskCommand(command), masked, command);
	}
});

test('a long command line is cut at a word and stays quick', () => {
	const masked = maskCommand(`node ${'a'.repeat(3990)} postgres://u:hunter2@localhost/db ${'b'.repeat(100_000)}`);
	assert.ok(!masked.includes('hunter') && masked.length <= 4000);
});

test('text for notifications holds no link syntax and no hidden characters', () => {
	const shown = plain('[Fix](command:x)\u202e\u0007\nnext');
	assert.doesNotMatch(shown, /[[\]()\u0000-\u001f\u202e]/);
	assert.match(shown, /Fix.*command:x.*next/);
});
