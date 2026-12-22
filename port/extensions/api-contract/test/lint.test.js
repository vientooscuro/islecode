'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { load, isApiText } = require('../lib/spec');
const { lint } = require('../lib/lint');
const { requestText } = require('../lib/request');
const { literals, find } = require('../lib/usage');

const files = {
	'api/openapi.yaml': `openapi: 3.1.0
servers: [{url: 'https://api.example.com/v1'}]
paths:
  /users/{id}/orders:
    post:
      operationId: make
      summary: Make an order
      requestBody:
        content:
          application/json:
            schema: {$ref: './schemas.yaml#/Order'}
            example: {currency: eur, total: many}
      responses:
        '200': {$ref: '#/components/responses/Gone'}
    get:
      operationId: make
      parameters:
        - {name: other, in: path, required: true, schema: {type: string}}
      responses:
        '200': {description: ok, content: {application/json: {schema: {$ref: '../../secret.yaml#/x'}}}}
`,
	'api/schemas.yaml': `Order:
  type: object
  required: [currency]
  properties:
    currency: {type: string, enum: [EUR, USD]}
    total: {type: integer}
    parent: {$ref: '#/Order'}
`,
};
const read = async file => files[file];

test('broken references, repeated ids, undeclared parameters and wrong examples', async () => {
	const problems = lint(await load('api/openapi.yaml', read)).map(problem => `${problem.file}:${problem.at.line + 1} ${problem.message}`);
	assert.deepStrictEqual(problems, [
		'api/openapi.yaml:14 Unresolved $ref. Nothing is at #/components/responses/Gone in api/openapi.yaml.',
		'api/openapi.yaml:20 Unresolved $ref. It points outside the folder.',
		'api/openapi.yaml:5 The path parameter {id} is not declared.',
		'api/openapi.yaml:12 The example does not match its schema: currency is "eur", which is not in enum.',
		'api/openapi.yaml:16 Duplicate operationId make, first used by POST /users/{id}/orders.',
		'api/openapi.yaml:15 The path parameter {id} is not declared.',
		'api/openapi.yaml:18 The path has no {other} for this parameter.',
	]);
});

test('a request for an operation', async () => {
	const bundle = await load('api/openapi.yaml', read);
	const { text } = requestText(bundle, bundle.operations()[0]);
	assert.strictEqual(text, '@baseUrl = https://api.example.com/v1\n@id = \n\n### Make an order\n# @name make\nPOST {{baseUrl}}/users/{{id}}/orders\nAccept: application/json\nContent-Type: application/json\n\n{\n  "currency": "eur",\n  "total": "many"\n}\n');
});

test('finds a route however its parameters are written', () => {
	const parts = literals('/users/{id}/orders');
	for (const code of ['get(`/users/${user.id}/orders`)', "'/users/:id/orders'", '"/users/%s/orders?x=1"', 'GET {{baseUrl}}/users/{{id}}/orders']) {
		assert.ok(find(code, parts) >= 0, code);
	}
	for (const code of ['/users/1/orders/2', '/users/orders', '/users/1/ordersList', '/users//orders']) {
		assert.strictEqual(find(code, parts), -1, code);
	}
	assert.strictEqual(literals('/{id}'), undefined);
	assert.ok(isApiText('{\n "openapi": "3.0.1"}') && isApiText('swagger: "2.0"') && !isApiText('name: openapi'));
});
