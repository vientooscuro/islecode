'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parse, requestAt, label } = require('../lib/parser');
const language = require('../lib/language');

const bodyOf = request => request.body.map(line => line.text).join('\n');

test('REST Client dialect: separators, names, URL over lines, comments, file variables', () => {
	const model = parse([
		'@host = example.test',
		'@token = abc',
		'',
		'# @name login',
		'POST https://{{host}}/login HTTP/1.1',
		'Content-Type: application/json',
		'',
		'{ "user": "a" }',
		'',
		'### List items',
		'// a comment',
		'GET https://{{host}}/items',
		'    ?page=1',
		'    &size=2',
		'Authorization: Bearer {{token}}',
	].join('\r\n'));
	assert.deepEqual(model.variables.map(item => [item.name, item.value]), [['host', 'example.test'], ['token', 'abc']]);
	const [login, list] = model.requests;
	assert.equal(login.name, 'login');
	assert.equal(login.method, 'POST');
	assert.equal(login.version, 'HTTP/1.1');
	assert.equal(bodyOf(login), '{ "user": "a" }');
	assert.deepEqual([login.line, login.bodyStart, login.bodyEnd], [4, 7, 7]);
	assert.equal(list.url, 'https://{{host}}/items?page=1&size=2');
	assert.equal(list.title, 'List items');
	assert.equal(label(list), 'List items');
	assert.equal(list.headers[0].name, 'Authorization');
	assert.deepEqual([...login.errors, ...list.errors], []);
});

test('IntelliJ dialect: directives, a URL alone, handlers, response references and history lines', () => {
	const model = parse([
		'### Get a token',
		'// @name auth',
		'# @no-redirect',
		'# @timeout 2 m',
		'# @insecure',
		'https://example.test/token',
		'Accept: application/json',
		'',
		'> {%',
		'    client.global.set("token", response.body.token);',
		'%}',
		'',
		'<> 2026-01-01T000000.200.json',
		'###',
		'POST https://example.test/upload',
		'Content-Type: text/plain',
		'',
		'first',
		'',
		'# part of the body',
		'>> out.txt',
		'###',
		'# only a comment',
		'###',
		'GRPC localhost:1/x',
	].join('\n'));
	const [auth, upload, grpc] = model.requests;
	assert.equal(model.requests.length, 3);
	assert.equal(auth.method, 'GET');
	assert.deepEqual(auth.settings, { noRedirect: true, timeoutMs: 120_000, insecure: true });
	assert.equal(auth.body.length, 0);
	assert.equal(auth.handler.line, 8);
	assert.match(auth.notes[0].message, /handlers are not run/);
	assert.equal(bodyOf(upload), 'first\n\n# part of the body');
	assert.match(upload.notes[0].message, /not supported/);
	assert.match(grpc.errors[0].message, /not supported/);
});

test('malformed headers and requests are errors, not requests sent wrong', () => {
	const [first] = parse('GET https://a.test/\nAccept application/json\nBad Name: x\n').requests;
	assert.deepEqual(first.errors.map(error => error.line), [1, 2]);
	assert.match(parse('POST\n').requests[0].errors[0].message, /needs a URL/);
	assert.match(parse('hello there\n').requests[0].errors[0].message, /method and a URL/);
	assert.equal(parse('').requests.length, 0);
	assert.equal(parse('# nothing\n@a = 1\n').requests.length, 0);
});

test('the request at a line, folding, symbols and completion', () => {
	const model = parse('### One\nGET https://a.test/1\nAccept: a\nX-A: b\n\n### Two\nPOST https://a.test/2\n\n{\n  "a": [\n    1\n  ]\n}\n');
	assert.equal(requestAt(model, 0).title, 'One');
	assert.equal(requestAt(model, 4).title, 'One');
	assert.equal(requestAt(model, 5).title, 'Two');
	assert.equal(requestAt(model, 99).title, 'Two');
	assert.deepEqual(language.foldingRanges(model), [[0, 3], [2, 3], [5, 12], [9, 10], [8, 11]]);
	assert.deepEqual(language.symbols(model).map(item => [item.name, item.detail]), [['One', 'GET https://a.test/1'], ['Two', 'POST https://a.test/2']]);
	const complete = (text, line, column) => language.completions(parse(text), line, column, [{ name: 'host' }]);
	assert.equal(complete('PO', 0, 2).kind, 'method');
	assert.equal(complete('GET http://a.test\nContent-T', 1, 9).kind, 'header');
	assert.equal(complete('GET http://a.test\nContent-Type: ap', 1, 16).kind, 'value');
	assert.equal(complete('GET http://a.test\n\nbo', 2, 2), undefined);
	const variable = complete('GET http://{{ho', 0, 15);
	assert.equal(variable.replaceFrom, 13);
	assert.equal(variable.items[0].insert, 'host}}');
});

test('input of any shape ends', () => {
	const long = `GET http://a.test/${' '.repeat(200_000)}x\n${'{{'.repeat(100_000)}\n${'<'.repeat(100_000)}\n`;
	const started = Date.now();
	language.problems(parse(long), () => ({ lookup: () => ({ value: '' }) }));
	assert.ok(Date.now() - started < 2000);
});
