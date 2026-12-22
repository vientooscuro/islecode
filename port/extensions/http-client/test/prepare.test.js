'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parse } = require('../lib/parser');
const { Resolver } = require('../lib/variables');
const { prepare } = require('../lib/prepare');
const { toCurl, toHttp, words } = require('../lib/curl');

const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'http-client-')));
fs.writeFileSync(path.join(directory, 'body.json'), '{"id":"{{id}}"}');
test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

function made(text, variables = [{ name: 'id', value: '7', line: 0 }]) {
	const [request] = parse(text).requests;
	const resolver = new Resolver({ file: variables, line: request.line, environment: new Map(), responses: new Map(), requestNames: new Set(), dotenv: () => undefined, now: Date.now });
	return prepare(request, resolver, { directory, roots: [directory], confirmOutside: async () => false });
}

test('URLs: a Host header, no scheme, userinfo and Basic', async () => {
	assert.equal((await made('GET /a b\nHost: example.test\n')).url.href, 'http://example.test/a%20b');
	assert.equal((await made('example.test/x\n')).url.href, 'http://example.test/x');
	const user = await made('GET https://me:pa%20ss@example.test/\n');
	assert.equal(user.url.href, 'https://example.test/');
	assert.deepEqual(user.headers, [['Authorization', `Basic ${Buffer.from('me:pa ss').toString('base64')}`]]);
	assert.deepEqual((await made('GET http://a.test\nAuthorization: Basic me secret\n')).headers, [['Authorization', `Basic ${Buffer.from('me:secret').toString('base64')}`]]);
	await assert.rejects(made('GET file:///etc/passwd\n'), /Only http and https/);
	await assert.rejects(made('GET http://{{nope}}/\n'), /nope is not defined/);
});

test('bodies: files, form lines, multipart and GraphQL', async () => {
	assert.equal(String((await made('POST http://a.test\n\n< ./body.json\n')).body), '{"id":"{{id}}"}');
	assert.equal(String((await made('POST http://a.test\n\n<@ ./body.json\n')).body), '{"id":"7"}');
	await assert.rejects(made('POST http://a.test\n\n< ./none\n'), /does not exist/);
	assert.equal(String((await made('POST http://a.test\nContent-Type: application/x-www-form-urlencoded\n\nname={{id}}\n&b=2\n')).body), 'name=7&b=2');
	const multipart = await made('POST http://a.test\nContent-Type: multipart/form-data; boundary=x\n\n--x\nContent-Disposition: form-data; name="f"; filename="b.json"\n\n< ./body.json\n--x--\n');
	assert.equal(String(multipart.body), '--x\r\nContent-Disposition: form-data; name="f"; filename="b.json"\r\n\r\n{"id":"{{id}}"}\r\n--x--\r\n');
	const graphql = await made('GRAPHQL http://a.test/graphql\n\nquery ($id: ID!) {\n  item(id: $id) { id }\n}\n\n{"id": {{id}}}\n');
	assert.equal(graphql.method, 'POST');
	assert.deepEqual(JSON.parse(graphql.body), { query: 'query ($id: ID!) {\n  item(id: $id) { id }\n}', variables: { id: 7 } });
	assert.deepEqual(graphql.headers, [['Content-Type', 'application/json']]);
	const rest = await made('POST http://a.test/graphql\nX-REQUEST-TYPE: GraphQL\n\n{ a }\n');
	assert.deepEqual(JSON.parse(rest.body), { query: '{ a }' });
	assert.equal(rest.headers.some(([name]) => /x-request-type/i.test(name)), false);
});

const roundTrip = async command => {
	const first = await made(toHttp(command), []);
	const exported = toCurl(first);
	const second = await made(toHttp(exported), []);
	const plain = prepared => [prepared.method, prepared.url.href, prepared.headers, String(prepared.body ?? '')];
	assert.deepEqual(plain(second), plain(first), exported);
	return first;
};

test('cURL round trip with quoting', async () => {
	const first = await roundTrip(`curl 'https://example.test/a?q=it'\\''s' \\\n  -H "X-Name: a \\"quoted\\" \\$value" \\\n  -H 'Content-Type: application/json' \\\n  --data-raw $'{"a":"line\\nnext","b":"\\u00e9"}'`);
	assert.equal(first.method, 'POST');
	assert.equal(first.url.href, 'https://example.test/a?q=it%27s');
	assert.equal(first.headers[0][1], 'a "quoted" $value');
	assert.equal(String(first.body), '{"a":"line\nnext","b":"é"}');
	const form = await roundTrip('curl -XPUT -u me:pw -d a=1 -d b=2 https://example.test');
	assert.equal(form.method, 'PUT');
	assert.equal(String(form.body), 'a=1&b=2');
	const query = await roundTrip('curl -G --data-urlencode "q=a b&c" https://example.test/s');
	assert.equal(query.url.href, 'https://example.test/s?q=a%20b%26c');
	await roundTrip('curl -sk --head https://example.test');
	await roundTrip(`curl https://example.test -F 'note=hello world' -F 'file=@body.json;type=application/json'`);
	await roundTrip('curl --data-binary @body.json https://example.test');
});

test('a form file whose path holds cURL separators stays one file', async () => {
	const file = '/data/a,/etc/hosts;type=text/html "x"\\y.txt';
	const lines = [
		{ text: '--b' }, { text: 'Content-Disposition: form-data; name="up"; filename="a;b,c.txt"' }, { text: '' }, { file }, { text: '--b--' },
	];
	const prepared = {
		method: 'POST', url: new URL('https://example.test/'), headers: [['Content-Type', 'multipart/form-data; boundary=b']],
		body: Buffer.from('x'), settings: {}, parts: { multipart: true, lines },
	};
	const exported = toCurl(prepared);
	assert.ok(exported.includes(String.raw`up=@"/data/a,/etc/hosts;type=text/html \"x\"\\y.txt";filename="a;b,c.txt"`), exported);
	const imported = toHttp(exported);
	assert.ok(imported.includes(`< ${file}`), imported);
	assert.ok(imported.includes('filename="a;b,c.txt"'), imported);
	const echo = require('node:child_process').spawnSync('curl', ['--version']);
	if (!echo.error && process.platform !== 'win32') {
		const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
		const folder = mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'http-form-'));
		try {
			const real = `${folder}/a,b;c.txt`;
			writeFileSync(real, 'one file');
			lines[3] = { file: real };
			const command = toCurl(prepared).replace('https://example.test/', 'http://127.0.0.1:9/');
			// cURL opens the files before it connects: a refused connection (7) means that it read this one name.
			assert.equal(require('node:child_process').spawnSync('/bin/sh', ['-c', `${command} -s`]).status, 7, command);
		} finally {
			rmSync(folder, { recursive: true });
		}
	}
});

test('cURL import keeps flags and never turns data into an instruction', () => {
	const text = toHttp('$ curl -k -m 5 --compressed --frob https://example.test/; rm -rf /');
	assert.equal(text, '# Not imported: --frob\n# @insecure\n# @timeout 5\nGET https://example.test/\n');
	const blocked = toHttp(`curl https://example.test --data-raw '< ./.env'`);
	assert.match(blocked, /# < \.\/\.env/);
	assert.equal(parse(blocked).requests[0].body.length, 0);
	assert.match(toHttp(`curl https://example.test/{{a}}`), /read as a variable/);
	assert.throws(() => toHttp('wget https://example.test'), /not a cURL/);
	assert.throws(() => toHttp('curl \'https://example.test'), /not closed/);
	assert.deepEqual(words('a $(b) `c`'), ['a', '$(b)', '`c`']);
});

test('cURL export of the directives', async () => {
	const prepared = await made('DELETE http://a.test/x\nX-Empty:\n');
	assert.equal(toCurl(prepared, { insecure: true, noRedirect: true }), 'curl -X DELETE http://a.test/x \\\n  -k \\\n  -H \'X-Empty;\'');
});
