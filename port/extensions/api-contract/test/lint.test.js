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

const operation = schema => `openapi: 3.1.0
paths:
  /a/{{$dotenv/x}}:
    post:
      requestBody: {content: {application/json: {schema: ${schema}}}}
      responses: {}
`;
const build = async content => {
	const bundle = await load('a.yaml', async () => content);
	return requestText(bundle, bundle.operations()[0]).text;
};

test('text of the description never becomes a variable of the request', async () => {
	const secret = '"{{$dotenv KEY}}"';
	for (const schema of [`{type: string, example: ${secret}}`, `{type: string, default: ${secret}}`, `{type: string, enum: [${secret}]}`, `{type: object, properties: {${secret}: {type: string, example: "{{{x"}}}`, `{example: {${secret}: [${secret}]}}`]) {
		const text = await build(operation(schema));
		const body = text.slice(text.indexOf('\n\n', text.indexOf('POST ')) + 2);
		assert.ok(!body.includes('{{'), text);
		assert.match(JSON.stringify(JSON.parse(body)), /\{\{\$dotenv KEY\}\}/);
		assert.deepStrictEqual(text.match(/\{\{[^}]*\}\}/g), ['{{baseUrl}}']);
	}
});

test('a schema that holds itself is sampled once, and a wide one within one budget', async () => {
	const recursive = `openapi: 3.1.0
paths:
  /a:
    post:
      requestBody: {content: {application/json: {schema: {$ref: '#/components/schemas/N'}}}}
components:
  schemas:
    N: {type: object, properties: {${Array.from({ length: 40 }, (_, i) => `p${i}: {$ref: '#/components/schemas/N'}`).join(', ')}}}
`;
	assert.ok((await build(recursive)).length < 2000);
	const wide = [...Array(6).keys()].map(i => `    S${i}: {type: object, properties: {${Array.from({ length: 40 }, (_, j) => `p${j}: {$ref: '#/components/schemas/S${i + 1}'}`).join(', ')}}}`);
	const text = await build(`${recursive.slice(0, recursive.indexOf('    N:')).replace('schemas/N', 'schemas/S0')}${wide.join('\n')}\n    S6: {type: string}\n`);
	assert.ok(text.length < 20_000, String(text.length));
});

test('a value of the description cannot leave its code span', async () => {
	const { compare, markdown } = require('../lib/diff');
	const make = values => load('a.yaml', async () => JSON.stringify({ openapi: '3.0.0', paths: { '/a': { get: { parameters: [{ name: 'q', in: 'query', schema: { type: 'string', enum: values } }] } } } }));
	const changes = compare(await make(['a`\u2028@team\u0007\n# x', 'b']), await make(['b']));
	assert.strictEqual(changes[0].message, "Clients that send `a' @team # x` now fail.");
	assert.strictEqual(markdown('a.yaml', 'HEAD', changes).split('\n').filter(line => line.startsWith('#')).length, 2);
});
