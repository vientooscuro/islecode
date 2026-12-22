'use strict';
const { test } = require('node:test');
const { quick, long } = require('../../agent-workspace/test/quick');
const { parseManifest } = require('../lib/manifests');
const { parseLock } = require('../lib/locks');

test('hostile manifests and lock files are read in linear time', async () => {
	await quick([long('.package('), long('.package(url: "https://a.example/b", from: "1.0.0")\n', 2_000_000), `.package(url: "${long('/')}a"`], text => parseManifest('swift', text));
	await quick([long('\\"'), `"${long('\\"')}\\`, long(', ')], text => {
		try {
			parseLock('bun.lock', text);
		} catch {
			// Not JSON.
		}
	});
});
