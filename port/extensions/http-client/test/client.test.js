'use strict';
// The transport against local servers.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const zlib = require('node:zlib');
const childProcess = require('node:child_process');
const { send, proxyFor } = require('../lib/client');
const { render, prettyJson } = require('../lib/render');

const servers = [];
function listen(server) {
	servers.push(server);
	return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
test.after(() => servers.forEach(server => {
	server.closeAllConnections?.();
	server.close();
}));

const seen = [];
let other;
let base;
test.before(async () => {
	other = `http://127.0.0.1:${await listen(http.createServer((request, response) => {
		seen.push(request.headers);
		response.end('other');
	}))}`;
	base = `http://127.0.0.1:${await listen(http.createServer((request, response) => {
		const chunks = [];
		request.on('data', chunk => chunks.push(chunk));
		request.on('end', () => {
			const route = request.url;
			if (route === '/away') {
				response.writeHead(302, { location: `${other}/landed` }).end();
			} else if (route === '/away-body') {
				response.writeHead(307, { location: `${other}/landed` }).end();
			} else if (route === '/here') {
				response.writeHead(302, { location: '/echo' }).end();
			} else if (route === '/loop') {
				response.writeHead(302, { location: '/loop' }).end();
			} else if (route === '/gzip') {
				response.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' }).end(zlib.gzipSync('compressed text'));
			} else if (route === '/big') {
				response.end(Buffer.alloc(100_000, 'a'));
			} else if (route === '/events') {
				response.writeHead(200, { 'content-type': 'text/event-stream' });
				response.write('data: 1\n\n');
				setTimeout(() => response.end('data: 2\n\n'), 400);
			} else if (route === '/forever') {
				response.writeHead(200, { 'content-type': 'text/event-stream' });
				response.write('data: 1\n\n');
			} else if (route === '/silent') {
				// Never answers.
			} else {
				response.writeHead(200, { 'content-type': 'application/json' });
				response.end(JSON.stringify({ method: request.method, headers: request.headers, body: Buffer.concat(chunks).toString() }));
			}
		});
	}))}`;
});

const get = (route, extra = {}, options = {}) => send({ method: 'GET', url: new URL(route, base), headers: [], body: undefined, ...extra }, { env: {}, ...options });

test('a request and its body, headers repeated and Content-Length computed', async () => {
	const result = await get('/echo', { method: 'POST', headers: [['X-A', '1'], ['X-A', '2'], ['Content-Length', '999']], body: Buffer.from('héllo') });
	const echo = JSON.parse(result.body);
	assert.equal(result.status, 200);
	assert.equal(echo.body, 'héllo');
	assert.equal(echo.headers['content-length'], '6');
	assert.equal(echo.headers['x-a'], '1, 2');
});

test('redirects drop credentials for another origin and keep them on the same', async () => {
	const headers = [['Authorization', 'Bearer t0ken'], ['Cookie', 'c=1'], ['X-Trace', 'keep'], ['X-Custom', 'carries s3cret-value']];
	const away = await get('/away', { headers }, { secrets: ['s3cret-value'] });
	assert.equal(String(away.body), 'other');
	const landed = seen.pop();
	assert.deepEqual([landed.authorization, landed.cookie, landed['x-custom'], landed['x-trace']], [undefined, undefined, undefined, 'keep']);
	assert.deepEqual(away.redirects[0].dropped, ['Authorization', 'Cookie', 'X-Custom']);
	const here = await get('/here', { method: 'POST', headers: [...headers, ['Content-Type', 'text/plain']], body: Buffer.from('x') });
	const echo = JSON.parse(here.body);
	assert.deepEqual([echo.method, echo.body, echo.headers.authorization, echo.headers['content-type']], ['GET', '', 'Bearer t0ken', undefined]);
	const resend = await get('/away-body', { method: 'POST', body: Buffer.from('password') });
	assert.equal(resend.status, 307);
	assert.match(resend.note, /another origin/);
	assert.equal(seen.length, 0);
	assert.match((await get('/loop')).note, /10 already/);
	assert.equal((await get('/here', {}, { followRedirects: false })).status, 302);
});

test('compression and the body cap', async () => {
	const unzipped = await get('/gzip');
	assert.equal(String(unzipped.body), 'compressed text');
	assert.equal(unzipped.decoded, true);
	const cut = await get('/big', {}, { maxBytes: 1000 });
	assert.equal(cut.body.length, 1000);
	assert.equal(cut.truncated, true);
});

test('a stream arrives in pieces and outlives the timeout between them', async () => {
	const chunks = [];
	const result = await get('/events', {}, { timeoutMs: 200, onData: chunk => chunks.push(String(chunk)) });
	assert.equal(result.streaming, true);
	assert.deepEqual(chunks, ['data: 1\n\n', 'data: 2\n\n']);
	assert.equal(result.interrupted, undefined);
});

test('cancel keeps what arrived; before an answer it fails; a silent server times out', async () => {
	const controller = new AbortController();
	const result = await get('/forever', {}, { signal: controller.signal, onData: () => controller.abort() });
	assert.equal(result.interrupted, 'Cancelled.');
	assert.equal(String(result.body), 'data: 1\n\n');
	const early = new AbortController();
	setTimeout(() => early.abort(), 50);
	await assert.rejects(get('/silent', {}, { signal: early.signal }), /Cancelled/);
	await assert.rejects(get('/silent', {}, { timeoutMs: 100 }), /No response in 0\.1 s/);
});

test('network errors say what happened', async () => {
	const port = await new Promise(resolve => {
		const server = net.createServer().listen(0, '127.0.0.1', () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
	await assert.rejects(get(`http://127.0.0.1:${port}/`), /refused/);
});

test('proxies of the environment', async () => {
	const env = { HTTPS_PROXY: 'proxy.test:8080', NO_PROXY: '.internal.test,other.test:8443', HTTP_PROXY: 'http://u:p@proxy.test:3128' };
	const via = url => proxyFor(new URL(url), env)?.host;
	assert.equal(via('https://example.test'), 'proxy.test:8080');
	assert.equal(via('https://a.internal.test'), undefined);
	assert.equal(via('https://other.test:8443'), undefined);
	assert.equal(via('https://other.test'), 'proxy.test:8080');
	assert.equal(via('http://localhost:1'), undefined);
	assert.equal(via('http://127.0.0.1'), undefined);
	assert.equal(via('http://example.test'), 'proxy.test:3128');
	const lines = [];
	const proxy = await listen(http.createServer((request, response) => {
		lines.push([request.url, request.headers['proxy-authorization'], request.headers.host]);
		response.end('proxied');
	}));
	const result = await get('http://example.test/path', {}, { env: { http_proxy: `http://u:p@127.0.0.1:${proxy}` } });
	assert.equal(String(result.body), 'proxied');
	assert.deepEqual(lines, [['http://example.test/path', `Basic ${Buffer.from('u:p').toString('base64')}`, 'example.test']]);
});

const openssl = childProcess.spawnSync('openssl', ['version']).status === 0;

test('certificates are verified, explained, and skipped only when asked, also through a proxy', { skip: !openssl }, async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'http-client-tls-'));
	const key = path.join(directory, 'key.pem');
	const cert = path.join(directory, 'cert.pem');
	childProcess.execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost'], { stdio: 'ignore' });
	const port = await listen(https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (request, response) => response.end('secure')));
	fs.rmSync(directory, { recursive: true, force: true });
	await assert.rejects(get(`https://localhost:${port}/`), /self-signed[\s\S]*# @insecure/);
	const result = await get(`https://localhost:${port}/`, {}, { insecure: true });
	assert.equal(String(result.body), 'secure');
	assert.equal(result.insecure, true);

	const proxy = http.createServer();
	const connected = [];
	proxy.on('connect', (request, socket) => {
		connected.push(request.url);
		const upstream = net.connect(port, '127.0.0.1', () => {
			socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
			upstream.pipe(socket);
			socket.pipe(upstream);
		});
		upstream.on('error', () => socket.destroy());
		socket.on('error', () => upstream.destroy());
	});
	const env = { https_proxy: `http://127.0.0.1:${await listen(proxy)}` };
	const through = await get('https://example.test/', {}, { env, insecure: true });
	assert.equal(String(through.body), 'secure');
	await assert.rejects(get('https://example.test/', {}, { env }), /@insecure/);
	assert.deepEqual(connected, ['example.test:443', 'example.test:443']);
});

test('the response document: status, size, masked URL, headers to fold, formatted body', () => {
	assert.equal(prettyJson('{"big":12345678901234567890,"s":"a,{\\"}","e":{},"l":[1,2]}'), '{\n  "big": 12345678901234567890,\n  "s": "a,{\\"}",\n  "e": {},\n  "l": [\n    1,\n    2\n  ]\n}');
	const head = { status: 200, statusText: 'OK', httpVersion: '1.1', headers: [['content-type', 'application/json'], ['x', 'y']], redirects: [], firstByteMs: 3 };
	const { text, headerLines } = render({ request: { method: 'GET', url: 'http://a.test/?k=s3cret' }, secrets: ['s3cret'], head, body: Buffer.from('{"a":1}'), totalMs: 5 });
	const lines = text.split('\n');
	assert.deepEqual(lines.slice(0, 3), ['HTTP/1.1 200 OK', 'Time: 5 ms (first byte 3 ms)   Size: 7 B', 'GET http://a.test/?k=••••••']);
	assert.deepEqual(headerLines, [4, 6]);
	assert.match(text, /\{\n  "a": 1\n\}\n$/);
	assert.match(render({ request: { method: 'GET', url: 'u' }, head, body: Buffer.from([0, 1]), totalMs: 1 }).text, /Binary body/);
	assert.match(render({ request: { method: 'GET', url: 'u' }, error: 'No.' }).text, /^Request Failed\n\nNo\./);
});
