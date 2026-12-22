'use strict';
// One check of one server: MCP initialize and tools/list over stdio, streamable HTTP or legacy SSE, then a clean end.
const childProcess = require('child_process');
const http = require('http');
const https = require('https');
const { put } = require('./jsonc');
const secrets = require('./secrets');
const { toolTokens } = require('./model');

const PROTOCOL = '2025-06-18';
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TOOLS = 1000;
const MAX_PAGES = 20;
// What Codex passes to a stdio server besides the entry's own variables.
const CODEX_ENV = ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'USER', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TZ', 'SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PATHEXT', 'ComSpec'];

class CheckError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}
const failed = message => new CheckError('failed', message);
const signIn = () => new CheckError('auth', 'the server asks for sign-in');

/** The entry with its variables filled from `env`, and every value that must not come back in a message. */
function resolve(entry, { env, root }) {
	const { config, source } = entry;
	const used = [];
	const expand = value =>
		String(value).replace(/\$\{(?:(workspaceFolder)|([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?|input:([^}]*))\}/g, (all, folder, name, fallback, input) => {
			if (input !== undefined) {
				throw failed('it needs a value VS Code asks you for');
			}
			if (folder) {
				return root ?? '';
			}
			const found = env[name] || fallback;
			if (found === undefined) {
				throw failed(`${name} is not set`);
			}
			used.push(found);
			return found;
		});
	const part = (map, key, value) => (!config.refs || config.refs.has(`${map}:${key}`) ? expand(value) : value);
	const text = value => (config.refs ? value : expand(value));
	const mapped = (map, object) => {
		const result = {};
		for (const [key, value] of Object.entries(object)) {
			put(result, key, part(map, key, value));
		}
		return result;
	};
	const resolved = {
		transport: config.transport,
		command: config.command === undefined ? undefined : text(config.command),
		args: config.args.map(text),
		cwd: config.cwd === undefined ? root : text(config.cwd),
		url: config.url === undefined ? undefined : text(config.url),
		env: mapped('env', config.env),
		headers: mapped('header', config.headers),
	};
	const base = source.agent === 'codex' ? Object.fromEntries(CODEX_ENV.filter(name => env[name] !== undefined).map(name => [name, env[name]])) : env;
	resolved.environment = { ...base, ...resolved.env };
	const args = resolved.args;
	const hidden = [
		...used,
		...Object.values(resolved.env),
		...Object.values(resolved.headers),
		...secrets.argSecrets(args).map(({ index, start, end }) => args[index].slice(start, end)),
		...secrets.urlSecrets(resolved.url ?? '').map(({ start, end }) => resolved.url.slice(start, end)),
		...Object.entries(env).filter(([name]) => secrets.SECRET_NAME.test(name)).map(([, value]) => value),
	];
	return { resolved, redact: secrets.redactor(hidden) };
}

const oneLine = (text, redact) => {
	const line = redact(text).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim();
	return line.length > 160 ? line.slice(0, 157) + '...' : line;
};

/** The handshake over a transport `{ request(method, params), notify(method), version(v) }`. */
async function converse(transport, redact) {
	const hello = await transport.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'islecode-mcp-check', version: '1.0.0' } });
	transport.version(typeof hello?.protocolVersion === 'string' ? hello.protocolVersion : PROTOCOL);
	await transport.notify('notifications/initialized');
	const tools = [];
	if (hello?.capabilities?.tools) {
		let cursor;
		for (let page = 0; page < MAX_PAGES && tools.length < MAX_TOOLS; page++) {
			const list = await transport.request('tools/list', cursor ? { cursor } : {});
			if (!Array.isArray(list?.tools)) {
				throw failed('tools/list did not return a list of tools');
			}
			for (const tool of list.tools.slice(0, MAX_TOOLS - tools.length)) {
				const description = typeof tool?.description === 'string' ? tool.description : '';
				const name = typeof tool?.name === 'string' ? tool.name : '';
				// The cost is of what the server sends; only a short, redacted part of it is kept.
				tools.push({ name: oneLine(name, redact), description: redact(description.slice(0, 4000)).slice(0, 2000), tokens: toolTokens({ name, description, inputSchema: tool?.inputSchema }) });
			}
			cursor = list.nextCursor;
			if (!cursor) {
				break;
			}
		}
	}
	return tools;
}

function answer(message) {
	if (message.error) {
		const text = String(message.error.message ?? 'error');
		if (message.error.code === 401 || /unauthori[sz]ed|authentication required|invalid[ _]token|token (has )?expired/i.test(text)) {
			throw signIn();
		}
		throw failed(text);
	}
	return message.result;
}

/** Matches replies to requests; answers what a server asks of the client. */
class Calls {
	constructor(send) {
		this.send = send;
		this.waiting = new Map();
		this.id = 0;
		this.error = undefined;
	}

	request(method, params) {
		if (this.error) {
			return Promise.reject(this.error);
		}
		const id = ++this.id;
		const reply = new Promise((res, reject) => this.waiting.set(id, { resolve: res, reject }));
		Promise.resolve(this.send({ jsonrpc: '2.0', id, method, params })).catch(error => this.fail(error));
		return reply.then(answer);
	}

	receive(line) {
		let messages;
		try {
			messages = [JSON.parse(line)].flat();
		} catch {
			return false;
		}
		for (const message of messages) {
			if (message?.method !== undefined && message.id !== undefined) {
				const reply = message.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Method not found' } };
				Promise.resolve(this.send({ jsonrpc: '2.0', id: message.id, ...reply })).catch(() => {});
			} else if (this.waiting.has(message?.id)) {
				this.waiting.get(message.id).resolve(message);
				this.waiting.delete(message.id);
			}
		}
		return true;
	}

	fail(error) {
		this.error ??= error;
		for (const waiting of this.waiting.values()) {
			waiting.reject(this.error);
		}
		this.waiting.clear();
	}
}

/** Calls `onLine` for each line of a stream, bounded in all. */
function lines(stream, onLine, onOverflow) {
	let buffer = '';
	let total = 0;
	stream.setEncoding('utf8');
	stream.on('data', chunk => {
		total += chunk.length;
		if (total > MAX_BYTES) {
			onOverflow();
			return;
		}
		buffer += chunk;
		for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
			const line = buffer.slice(0, end).replace(/\r$/, '');
			buffer = buffer.slice(end + 1);
			onLine(line);
		}
	});
}

function stdio(server, redact, signal) {
	const windows = process.platform === 'win32';
	let child;
	try {
		// Its own group, so that the end reaches what npx and uvx start.
		child = childProcess.spawn(server.command, server.args, { cwd: server.cwd, env: server.environment, stdio: ['pipe', 'pipe', 'pipe'], detached: !windows, windowsHide: true });
	} catch {
		throw failed('the command could not be started');
	}
	let stderr = '';
	let garbage = 0;
	const calls = new Calls(message => void child.stdin.write(JSON.stringify(message) + '\n'));
	const closed = new Promise(done => {
		child.on('error', error => {
			calls.fail(failed(error.code === 'ENOENT' ? `${oneLine(server.command, redact)} was not found` : `the command could not be started (${error.code})`));
			done();
		});
		child.on('close', code => {
			const last = stderr.split('\n').map(line => oneLine(line, redact)).filter(Boolean).pop();
			calls.fail(failed(last ? `exited: ${last}` : `exited with code ${code ?? 'none'} without answering`));
			done();
		});
	});
	child.stdin.on('error', () => {});
	child.stderr.setEncoding('utf8');
	child.stderr.on('data', chunk => (stderr = (stderr + chunk).slice(-4096)));
	lines(
		child.stdout,
		line => {
			if (line.trim() && !calls.receive(line) && ++garbage > 50) {
				calls.fail(failed('the output is not MCP'));
			}
		},
		() => calls.fail(failed('the output is too large')),
	);
	const kill = name => {
		try {
			process.kill(windows ? child.pid : -child.pid, name);
		} catch {
			// Already gone.
		}
	};
	const wait = ms => Promise.race([closed.then(() => true), new Promise(done => setTimeout(done, ms, false).unref?.())]);
	signal.addEventListener('abort', () => calls.fail(signal.reason), { once: true });
	return {
		request: (method, params) => calls.request(method, params),
		notify: method => void child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'),
		version() {},
		/** Closes the input, then asks, then insists. */
		async close(hard) {
			child.stdin.end();
			if (child.pid === undefined) {
				return;
			}
			if (hard || !(await wait(500))) {
				kill('SIGTERM');
				await wait(1000);
			}
			kill('SIGKILL');
			await wait(500);
			child.stdout.destroy();
			child.stderr.destroy();
		},
	};
}

/** A request that follows redirects only within the origin it was configured for. */
function send(url, { method, headers, body, signal }, redirects = 0) {
	return new Promise((done, reject) => {
		const client = url.protocol === 'https:' ? https : http;
		const request = client.request(url, { method, headers, signal }, response => {
			const { statusCode: status } = response;
			if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
				response.resume();
				let next;
				try {
					next = new URL(response.headers.location, url);
				} catch {
					reject(failed('the server redirects to an invalid address'));
					return;
				}
				if (next.origin !== url.origin) {
					reject(failed('the server redirects to another origin, which gets nothing'));
				} else if (redirects >= 3 || status === 303) {
					reject(failed('too many redirects'));
				} else {
					send(next, { method, headers, body, signal }, redirects + 1).then(done, reject);
				}
				return;
			}
			done(response);
		});
		request.on('error', error => reject(signal.aborted ? signal.reason : failed(`cannot connect (${error.code ?? 'network error'})`)));
		request.end(body);
	});
}

function statusError(status) {
	return status === 401 || status === 403 ? signIn() : failed(`the server answered HTTP ${status}`);
}

/** Server-sent events: `onEvent(name, data)`. */
function events(stream, onEvent, onOverflow) {
	let name = 'message';
	let data = [];
	lines(
		stream,
		line => {
			if (line === '') {
				if (data.length) {
					onEvent(name, data.join('\n'));
				}
				name = 'message';
				data = [];
			} else if (line.startsWith('event:')) {
				name = line.slice(6).trim();
			} else if (line.startsWith('data:')) {
				data.push(line.slice(line[5] === ' ' ? 6 : 5));
			}
		},
		onOverflow,
	);
}

function address(server) {
	let url;
	try {
		if (secrets.isAmbiguousUrl(server.url)) {
			throw new Error('ambiguous');
		}
		url = new URL(server.url);
	} catch {
		throw failed('the URL is not valid');
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw failed('the URL is not an http or https address');
	}
	return url;
}

function streamable(server, redact, signal) {
	const url = address(server);
	let session;
	let version;
	const headers = () => ({
		...server.headers,
		'content-type': 'application/json',
		accept: 'application/json, text/event-stream',
		...(session ? { 'mcp-session-id': session } : {}),
		...(version ? { 'mcp-protocol-version': version } : {}),
	});
	const post = async message => {
		const body = JSON.stringify(message);
		const response = await send(url, { method: 'POST', headers: { ...headers(), 'content-length': Buffer.byteLength(body) }, body, signal });
		const { statusCode: status } = response;
		if (status < 200 || status >= 300) {
			response.resume();
			throw statusError(status);
		}
		session ??= response.headers['mcp-session-id'];
		return response;
	};
	let id = 0;
	return {
		async request(method, params) {
			const request = { jsonrpc: '2.0', id: ++id, method, params };
			const response = await post(request);
			const reply = await new Promise((done, reject) => {
				const tooLarge = () => (reject(failed('the answer is too large')), response.destroy());
				const take = text => {
					let messages;
					try {
						messages = [JSON.parse(text)].flat();
					} catch {
						reject(failed('the answer is not MCP'));
						return;
					}
					const found = messages.find(message => message?.id === request.id);
					if (found) {
						done(found);
						response.destroy();
					}
				};
				if (String(response.headers['content-type']).startsWith('text/event-stream')) {
					events(response, (name, data) => take(data), tooLarge);
					response.on('end', () => reject(failed('the stream ended without an answer')));
				} else {
					let body = '';
					response.setEncoding('utf8');
					response.on('data', chunk => (body.length + chunk.length > MAX_BYTES ? tooLarge() : (body += chunk)));
					response.on('end', () => (take(body), reject(failed('the answer is not MCP'))));
				}
				response.on('error', () => reject(signal.aborted ? signal.reason : failed('the connection broke')));
			});
			return answer(reply);
		},
		async notify(method) {
			(await post({ jsonrpc: '2.0', method })).resume();
		},
		version: value => (version = value),
		async close() {
			if (session) {
				await send(url, { method: 'DELETE', headers: headers(), signal: AbortSignal.timeout(2000) }).then(response => response.resume(), () => {});
			}
		},
	};
}

async function sse(server, redact, signal) {
	const url = address(server);
	const stream = await send(url, { method: 'GET', headers: { ...server.headers, accept: 'text/event-stream' }, signal });
	if (stream.statusCode !== 200) {
		stream.destroy();
		throw statusError(stream.statusCode);
	}
	let endpoint;
	let calls;
	const ready = new Promise((done, reject) => {
		calls = new Calls(async message => {
			const body = JSON.stringify(message);
			const response = await send(endpoint, { method: 'POST', headers: { ...server.headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, body, signal });
			response.resume();
			if (response.statusCode >= 300) {
				throw statusError(response.statusCode);
			}
		});
		const stop = error => (calls.fail(error), reject(error));
		events(
			stream,
			(name, data) => {
				if (name === 'endpoint' && !endpoint) {
					const next = new URL(data, url);
					if (next.origin !== url.origin) {
						stop(failed('the server points to another origin, which gets nothing'));
					} else {
						endpoint = next;
						done();
					}
				} else if (name === 'message' && !calls.receive(data)) {
					stop(failed('the output is not MCP'));
				}
			},
			() => stop(failed('the answer is too large')),
		);
		stream.on('error', () => stop(signal.aborted ? signal.reason : failed('the connection broke')));
		stream.on('end', () => stop(failed('the stream ended without an answer')));
		signal.addEventListener('abort', () => stop(signal.reason), { once: true });
	});
	try {
		await ready;
	} catch (error) {
		stream.destroy();
		throw error;
	}
	return {
		request: (method, params) => calls.request(method, params),
		async notify(method) {
			await calls.send({ jsonrpc: '2.0', method });
		},
		version() {},
		close: async () => void stream.destroy(),
	};
}

/** `{ status: 'ok', tools }`, `{ status: 'auth' }` or `{ status: 'failed', reason }`; `cancelled` when `signal` stops it. */
async function check(entry, { env, root, timeout = 30_000, signal }) {
	const controller = new AbortController();
	const stop = reason => controller.abort(reason);
	const timer = setTimeout(() => stop(failed(`no answer in ${Math.round(timeout / 1000)} s`)), timeout);
	const cancel = () => stop(new CheckError('cancelled', 'stopped'));
	signal?.addEventListener('abort', cancel, { once: true });
	if (signal?.aborted) {
		cancel();
	}
	let transport;
	let redact = String;
	try {
		controller.signal.throwIfAborted();
		const found = resolve(entry, { env, root });
		redact = found.redact;
		const open = { stdio, http: streamable, sse }[found.resolved.transport];
		transport = await open(found.resolved, redact, controller.signal);
		const aborted = new Promise((done, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }));
		controller.signal.throwIfAborted();
		const tools = await Promise.race([converse(transport, redact), aborted]);
		return { status: 'ok', tools };
	} catch (error) {
		if (error.status === 'auth' || error.status === 'cancelled') {
			return { status: error.status };
		}
		return { status: 'failed', reason: oneLine(error.status ? error.message : 'the check failed', redact) };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener('abort', cancel);
		await transport?.close(controller.signal.aborted);
	}
}

module.exports = { check, resolve };
