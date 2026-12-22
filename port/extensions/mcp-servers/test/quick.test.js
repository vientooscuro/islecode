'use strict';
const { test } = require('node:test');
const { quick, long } = require('../../agent-workspace/test/quick');
const { maskArgs, maskUrl, looksSecret, redactor } = require('../lib/secrets');

test('hostile server settings are masked in linear time', () =>
	quick(['a', 'a.', 'a-', 'key', 'eyJ', 'eyJaaaaaaaa.', '/', 'sk-', '${a:-'].flatMap(unit => [long(unit), `${long(unit)}\0x`]), text => {
		maskUrl(text);
		maskUrl(`https://a.example/${text}`);
		maskArgs([text, `x ${text}://`, `${text}:`]);
		looksSecret(text);
		redactor(['value'])(text);
	}));
