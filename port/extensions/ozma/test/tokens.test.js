'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { scan } = require('../tokens');

function pairs(text, catalog, mode) {
	return scan(text, catalog, mode).map(t => [text.slice(t.start, t.start + t.length), t.type]);
}

test('FunQL resolves a later alias, catalog field, reference, user view and parameter', () => {
	const catalog = [{ kind: 'Entity', schema: 'crm', name: 'contacts', fields: ['email'] },
		{ kind: 'View', schema: 'crm', name: 'contact_form' }];
	const tokens = pairs('select @link = &crm.contact_form, c.owner=>id, email from "crm".contacts as c where id = $person', catalog);
	for (const pair of [['@link','decorator'], ['contact_form','interface'], ['owner','property'], ['email','property'],
		['"crm"','namespace'], ['contacts','type'], ['$person','parameter']]) assert.ok(tokens.some(([key, type]) => key === pair[0] && type === pair[1]));
	assert.equal(tokens.filter(([key, type]) => key === 'c' && type === 'variable').length, 2);
	assert.deepEqual(pairs('select email from other'), [['select','keyword'], ['from','keyword'], ['other','type']]);
});

test('nested comments and strings exclude syntax and split UTF-16 spans on CRLF', () => {
	assert.deepEqual(pairs("/* 🙂\r\n/* select */ */ '💬' $$user_id"), [
		['/* 🙂','comment'], ['/* select */ */','comment'], ["'💬'",'string'], ['$$user_id','parameter']]);
});

test('JavaScript and document filters use their own syntax', () => {
	assert.deepEqual(pairs('await api.run("x"); // select', [], 'javascript'), [
		['await','keyword'], ['.','operator'], ['run','function'], ['"x"','string'], ['// select','comment']]);
	assert.deepEqual(pairs('{"id":2}', [], 'filter'), [['"id"','property'], [':','operator'], ['2','number']]);
});
