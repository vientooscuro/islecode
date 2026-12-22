'use strict';
const { test } = require('node:test');
const { quick, long } = require('../../agent-workspace/test/quick');
const { parse } = require('../lib/parser');
const { placeholders } = require('../lib/variables');

test('a hostile request file is read in linear time', async () => {
	await quick([`GET https://a.example\n\n${long('\n')}x`, `GET https://a.example\n\n${long('\r\n')}x`], parse);
	await quick([long('}'), long('{'), long('{{a')], placeholders);
});
