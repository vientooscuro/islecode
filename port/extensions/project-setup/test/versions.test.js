'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseRange, satisfies, overlaps } = require('../lib/versions');
const { sdkRange } = require('../lib/declared');

const check = (spec, version) => satisfies(version.split('.').map(Number), parseRange(spec));

test('the specifications of npm, Python and RubyGems', () => {
	for (const [spec, yes, no] of [
		['20', '20.11.1', '21.0.0'],
		['v20.11', '20.11.9', '20.12.0'],
		['20.11.1', '20.11.1', '20.11.2'],
		['^20.1.0', '20.9.0', '20.0.0'],
		['^0.3.1', '0.3.9', '0.4.0'],
		['~20.1.2', '20.1.9', '20.2.0'],
		['>=18 <21 || 22.x', '22.4.0', '21.0.0'],
		['>= 18.0.0', '30.0.0', '17.9.9'],
		['>20', '21.0.0', '20.5.0'],
		['18 - 20', '20.9.9', '21.0.0'],
		['>=3.10,<3.13', '3.12.4', '3.13.0'],
		['~=3.11', '3.12.0', '4.0.0'],
		['~> 3.2.1', '3.2.9', '3.3.0'],
		['==3.11.*', '3.11.8', '3.10.0'],
	]) {
		assert.ok(check(spec, yes), `${spec} takes ${yes}`);
		assert.ok(!check(spec, no), `${spec} refuses ${no}`);
	}
	assert.strictEqual(parseRange('lts/*'), undefined);
	assert.strictEqual(parseRange('stable'), undefined);
});

test('two specifications that cannot both hold', () => {
	assert.ok(!overlaps(parseRange('18'), parseRange('>=20')));
	assert.ok(overlaps(parseRange('20'), parseRange('>=20.5')));
});

test('dotnet rollForward', () => {
	assert.ok(satisfies([8, 0, 105], sdkRange('8.0.100')));
	assert.ok(!satisfies([8, 0, 200], sdkRange('8.0.100')));
	assert.ok(satisfies([8, 0, 200], sdkRange('8.0.100', 'latestFeature')));
});
