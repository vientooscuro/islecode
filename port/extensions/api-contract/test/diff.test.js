'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { load } = require('../lib/spec');
const { compare, markdown, headline } = require('../lib/diff');

const spec = (schema, direction) => {
	const operation = direction === 'request'
		? { requestBody: { content: { 'application/json': { schema } } }, responses: { 200: { description: 'ok' } } }
		: { responses: { 200: { description: 'ok', content: { 'application/json': { schema } } } } };
	return JSON.stringify({ openapi: '3.1.0', paths: { '/payments': { post: operation } } });
};
const bundle = content => load('api.json', async file => file === 'api.json' ? content : undefined);
const diff = async (before, after) => compare(await bundle(before), await bundle(after));
const levelOf = changes => changes[0]?.level ?? 'none';

const object = (properties, required = [], extra = {}) => ({ type: 'object', properties, required, ...extra });
const str = { type: 'string' };

// name, before, after, verdict in a request, verdict in a response
const TABLE = [
	['field becomes required', object({ a: str }), object({ a: str }, ['a']), 'breaking', 'compatible'],
	['field becomes optional', object({ a: str }, ['a']), object({ a: str }), 'compatible', 'breaking'],
	['new optional field', object({}), object({ a: str }), 'compatible', 'compatible'],
	['new required field', object({}), object({ a: str }, ['a']), 'breaking', 'compatible'],
	['required field removed', object({ a: str }, ['a']), object({}), 'risky', 'breaking'],
	['optional field removed', object({ a: str }), object({}), 'risky', 'risky'],
	['enum loses a value', { type: 'string', enum: ['a', 'b'] }, { type: 'string', enum: ['a'] }, 'breaking', 'compatible'],
	['enum gains a value', { type: 'string', enum: ['a'] }, { type: 'string', enum: ['a', 'b'] }, 'compatible', 'risky'],
	['enum appears', str, { type: 'string', enum: ['a'] }, 'breaking', 'compatible'],
	['integer widens to number', { type: 'integer' }, { type: 'number' }, 'compatible', 'breaking'],
	['number narrows to integer', { type: 'number' }, { type: 'integer' }, 'breaking', 'compatible'],
	['type changes', str, { type: 'boolean' }, 'breaking', 'breaking'],
	['becomes nullable', str, { type: ['string', 'null'] }, 'compatible', 'breaking'],
	['no longer nullable', { type: 'string', nullable: true }, str, 'breaking', 'compatible'],
	['maxLength shrinks', { type: 'string', maxLength: 10 }, { type: 'string', maxLength: 5 }, 'breaking', 'compatible'],
	['maxLength grows', { type: 'string', maxLength: 5 }, { type: 'string', maxLength: 10 }, 'compatible', 'risky'],
	['format changes', { type: 'string', format: 'date' }, { type: 'string', format: 'date-time' }, 'risky', 'risky'],
	['closed object', object({}), object({}, [], { additionalProperties: false }), 'breaking', 'none'],
	['oneOf loses a shape', { oneOf: [str, { type: 'integer' }] }, { oneOf: [str] }, 'breaking', 'compatible'],
	['oneOf gains a shape', { oneOf: [str] }, { oneOf: [str, { type: 'integer' }] }, 'compatible', 'risky'],
	['allOf adds a requirement', { allOf: [object({ a: str })] }, { allOf: [object({ a: str }), { required: ['a'] }] }, 'breaking', 'compatible'],
	['allOf split without a change', object({ a: str, b: str }, ['a']), { allOf: [object({ a: str }, ['a']), object({ b: str })] }, 'none', 'none'],
	['array item field required', { type: 'array', items: object({ a: str }) }, { type: 'array', items: object({ a: str }, ['a']) }, 'breaking', 'compatible'],
];

for (const [name, before, after, request, response] of TABLE) {
	test(name, async () => {
		for (const [direction, expected] of [['request', request], ['response', response]]) {
			const changes = await diff(spec(before, direction), spec(after, direction));
			assert.strictEqual(levelOf(changes), expected, `${direction}: ${JSON.stringify(changes.map(change => change.message))}`);
		}
	});
}

const api = paths => `openapi: 3.0.3\npaths:\n${paths}`;

test('the sentence, the direction and the line of a new required field', async () => {
	const before = api(`  /pay:
    post:
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                currency: {type: string}
      responses:
        '200': {description: ok}
`);
	const after = before.replace('              properties:', '              required:\n                - currency\n              properties:');
	const [change] = await diff(before, after);
	assert.strictEqual(change.message, 'Clients that send no `currency` now fail.');
	assert.strictEqual(change.direction, 'request');
	assert.strictEqual(change.path, 'body.currency');
	assert.deepStrictEqual([change.at.line, change.at.column], [after.split('\n').indexOf('                - currency'), 18]);
	assert.match(markdown('api.yaml', 'HEAD', [change]), /## Breaking\n\n- `POST \/pay`, request `body.currency`: Clients that send no `currency` now fail\./);
});

test('operations, parameters, statuses and security', async () => {
	const before = api(`  /users/{id}:
    get:
      parameters: [{name: id, in: path, required: true, schema: {type: string}}, {name: q, in: query, schema: {type: string}}]
      responses:
        '200': {description: ok}
        '404': {description: no}
    delete:
      responses:
        '204': {description: gone}
`);
	const after = api(`  /users/{userId}:
    get:
      security: [{key: []}]
      parameters: [{name: userId, in: path, required: true, schema: {type: string}}, {name: q, in: query, required: true, schema: {type: string}}]
      responses:
        '201': {description: ok}
`);
	const messages = (await diff(before, after)).map(change => `${change.level} ${change.message}`);
	assert.deepStrictEqual(messages.filter(message => message.startsWith('breaking')), [
		'breaking Clients must now authenticate with `key`.',
		'breaking Clients that send no `q` now fail: the query parameter is required.',
		'breaking Clients that expect 200 no longer get it.',
		'breaking Clients that call `DELETE /users/{id}` now fail: it is removed.',
	]);
	assert.strictEqual(headline(await diff(before, before)), 'No API changes');
});

test('a shared component is reported once with its operations, and cycles end', async () => {
	const make = required => api(`  /a:
    get:
      responses:
        '200': {description: ok, content: {application/json: {schema: {$ref: '#/components/schemas/Node'}}}}
  /b:
    get:
      responses:
        '200': {description: ok, content: {application/json: {schema: {$ref: '#/components/schemas/Node'}}}}
components:
  schemas:
    Node:
      type: object
      required: [${required}]
      properties:
        name: {type: string}
        child: {$ref: '#/components/schemas/Node'}
        loop: {$ref: '#/components/schemas/Loop'}
    Loop: {$ref: '#/components/schemas/Loop'}
`);
	const changes = await diff(make('name'), make(''));
	assert.strictEqual(changes.length, 1);
	assert.deepStrictEqual(changes[0].operations, ['GET /a', 'GET /b']);
});

test('swagger 2 body and responses', async () => {
	const make = required => `swagger: '2.0'
paths:
  /a:
    post:
      parameters:
        - {name: b, in: body, schema: {type: object, required: [${required}], properties: {x: {type: string}}}}
      responses:
        200: {description: ok}
`;
	const changes = await diff(make(''), make('x'));
	assert.deepStrictEqual(changes.map(change => change.level), ['breaking']);
});
