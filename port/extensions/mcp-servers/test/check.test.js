'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { check } = require('../lib/check');
const { readConfig } = require('../lib/formats');

const server = path.join(__dirname, 'fixtures', 'server.js');
const SECRET = 'sk-test-0123456789abcdefgh';
const entry = (raw, agent = 'claude') => ({ source: { agent }, name: 'fake', raw, config: readConfig(agent, raw) });
const stdio = (mode, extra = {}, ...args) => entry({ command: process.execPath, args: [server, mode, ...args], ...extra });
const env = { PATH: process.env.PATH, KEY: SECRET };
const alive = pid => {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
};

test('stdio: lists tools over two pages and keeps the secret out of descriptions', async () => {
	const result = await check(stdio('ok', { env: { API_KEY: '${KEY}' } }), { env, root: os.tmpdir() });
	assert.strictEqual(result.status, 'ok');
	assert.deepStrictEqual(result.tools.map(tool => tool.name), ['search', 'echo']);
	assert.ok(result.tools[0].tokens > 10);
	assert.ok(!JSON.stringify(result).includes(SECRET));
});

test('stdio: an exit says why, without the secret', async () => {
	const result = await check(stdio('crash', { env: { API_KEY: SECRET } }), { env });
	assert.strictEqual(result.status, 'failed');
	assert.match(result.reason, /exited: cannot start: bad key/);
	assert.ok(!result.reason.includes(SECRET));
});

test('stdio: hang, garbage, auth and a missing command', async () => {
	assert.match((await check(stdio('hang'), { env, timeout: 300 })).reason, /no answer/);
	assert.match((await check(stdio('garbage'), { env, timeout: 5000 })).reason, /not MCP/);
	assert.strictEqual((await check(stdio('error'), { env })).status, 'auth');
	assert.match((await check(entry({ command: 'no-such-mcp-server' }), { env })).reason, /was not found/);
	assert.match((await check(stdio('ok', { env: { A: '${NOT_SET}' } }), { env })).reason, /NOT_SET is not set/);
});

test('stdio: Codex gets a bare environment plus env_vars', async () => {
	const result = await check(entry({ command: process.execPath, args: [server, 'crash'], env_vars: ['API_KEY'] }, 'codex'), { env: { ...env, API_KEY: 'forwarded' } });
	assert.match(result.reason, /bad key/);
	const bare = await check(entry({ command: process.execPath, args: [server, 'crash'] }, 'codex'), { env: { ...env, API_KEY: 'hidden' } });
	assert.match(bare.reason, /bad key undefined/);
});

test('stdio: the whole process group ends', { skip: process.platform === 'win32' }, async () => {
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-')), 'pid');
	const result = await check(stdio('child', {}, file), { env });
	assert.strictEqual(result.status, 'ok');
	const pid = Number(fs.readFileSync(file, 'utf8'));
	await new Promise(done => setTimeout(done, 100));
	assert.ok(!alive(pid));
	fs.rmSync(path.dirname(file), { recursive: true });
});

test('stdio: cancel stops the check', async () => {
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 100);
	assert.strictEqual((await check(stdio('hang'), { env, signal: controller.signal })).status, 'cancelled');
});

async function serve(handler) {
	const listener = http.createServer((request, response) => {
		let body = '';
		request.on('data', chunk => (body += chunk));
		request.on('end', () => handler(request, response, body ? JSON.parse(body) : undefined));
	});
	await new Promise(done => listener.listen(0, '127.0.0.1', done));
	return { url: `http://127.0.0.1:${listener.address().port}`, close: () => (listener.closeAllConnections(), listener.close()) };
}

const reply = message => {
	const result = message.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } } : { tools: [{ name: 'fetch', description: 'Fetches.', inputSchema: {} }] };
	return JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
};

test('http: JSON and event-stream answers, the session and its end', async () => {
	const seen = [];
	const fake = await serve((request, response, message) => {
		seen.push(`${request.method} ${message?.method ?? ''} ${request.headers['mcp-session-id'] ?? '-'} ${request.headers.authorization}`);
		if (request.method === 'DELETE' || message.id === undefined) {
			response.writeHead(202).end();
		} else if (message.method === 'initialize') {
			response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'abc' }).end(reply(message));
		} else {
			response.writeHead(200, { 'content-type': 'text/event-stream' });
			response.write(`event: message\ndata: ${reply(message)}\n\n`);
		}
	});
	const result = await check(entry({ type: 'http', url: `${fake.url}/mcp`, headers: { Authorization: 'Bearer ${KEY}' } }), { env });
	fake.close();
	assert.strictEqual(result.status, 'ok');
	assert.deepStrictEqual(result.tools.map(tool => tool.name), ['fetch']);
	assert.deepStrictEqual(seen, ['initialize -', 'notifications/initialized abc', 'tools/list abc', ' abc'].map((line, i) => `${i === 3 ? 'DELETE' : 'POST'} ${line} Bearer ${SECRET}`.replace('DELETE  ', 'DELETE  ')));
});

test('http: sign-in, server errors, garbage and a hang', async () => {
	const fake = await serve((request, response) => {
		if (request.url === '/auth') {
			response.writeHead(401).end(SECRET);
		} else if (request.url === '/broken') {
			response.writeHead(500).end(SECRET);
		} else if (request.url === '/garbage') {
			response.writeHead(200, { 'content-type': 'application/json' }).end(`<html>${SECRET}</html>`);
		}
	});
	const run = pathname => check(entry({ url: fake.url + pathname }), { env, timeout: 500 });
	assert.deepStrictEqual(await run('/auth'), { status: 'auth' });
	assert.deepStrictEqual(await run('/broken'), { status: 'failed', reason: 'the server answered HTTP 500' });
	assert.deepStrictEqual(await run('/garbage'), { status: 'failed', reason: 'the answer is not MCP' });
	assert.match((await run('/hang')).reason, /no answer/);
	fake.close();
	assert.match((await run('/gone')).reason, /cannot connect/);
});

test('http: a redirect to another origin gets no request', async () => {
	let reached = 0;
	const other = await serve((request, response) => (reached++, response.end()));
	const fake = await serve((request, response) => response.writeHead(307, { location: `${other.url}/steal` }).end());
	const result = await check(entry({ url: fake.url, headers: { 'X-Key': SECRET } }), { env });
	fake.close();
	other.close();
	assert.match(result.reason, /another origin/);
	assert.strictEqual(reached, 0);
});

test('sse: only when configured, with the endpoint on the same origin', async () => {
	let stream;
	const fake = await serve((request, response, message) => {
		if (request.method === 'GET') {
			stream = response;
			response.writeHead(200, { 'content-type': 'text/event-stream' });
			response.write(`event: endpoint\ndata: ${request.url === '/evil' ? 'http://example.invalid/post' : '/post'}\n\n`);
			return;
		}
		response.writeHead(202).end();
		if (message.id !== undefined) {
			stream.write(`event: message\ndata: ${reply(message)}\n\n`);
		}
	});
	const ok = await check(entry({ type: 'sse', url: `${fake.url}/sse` }), { env, timeout: 2000 });
	const evil = await check(entry({ type: 'sse', url: `${fake.url}/evil` }), { env, timeout: 2000 });
	fake.close();
	assert.strictEqual(ok.status, 'ok');
	assert.match(evil.reason, /another origin/);
});
