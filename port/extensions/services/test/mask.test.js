'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { maskCommand } = require('../lib/mask');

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
		'mysql -uroot -phunter2': 'mysql -uroot -p***',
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
