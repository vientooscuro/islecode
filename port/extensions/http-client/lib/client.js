'use strict';
// HTTP/1.1 over Node's http, net and tls, the same under Bun. Redirects, proxies, the timeout, the body cap and
// decompression are handled here, so nothing differs between the two runtimes.
const http = require('http');
const net = require('net');
const tls = require('tls');
const zlib = require('zlib');

const MAX_REDIRECTS = 10;
const USER_AGENT = 'IsleCode-HTTP-Client/1.0';
const CREDENTIAL_HEADER = /authorization|cookie|token|secret|api-?key|auth|passw|credential|session/i;

const CERTIFICATE_ERRORS = {
	DEPTH_ZERO_SELF_SIGNED_CERT: 'The server\'s certificate is self-signed.',
	SELF_SIGNED_CERT_IN_CHAIN: 'The certificate chain ends in a certificate this computer does not trust.',
	CERT_HAS_EXPIRED: 'The server\'s certificate has expired.',
	CERT_NOT_YET_VALID: 'The server\'s certificate is not valid yet. Check this computer\'s clock.',
	ERR_TLS_CERT_ALTNAME_INVALID: 'The certificate is for another host name.',
	UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'The certificate is signed by an authority this computer does not know, or the server does not send its intermediate certificate.',
	UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'The certificate is signed by an authority this computer does not know, or the server does not send its intermediate certificate.',
	UNABLE_TO_GET_ISSUER_CERT: 'The certificate is signed by an authority this computer does not know.',
	CERT_REVOKED: 'The server\'s certificate was revoked.',
};

const NETWORK_ERRORS = {
	ENOTFOUND: 'The host name was not found.',
	EAI_AGAIN: 'The host name could not be resolved.',
	ECONNREFUSED: 'The connection was refused: nothing listens on that port.',
	ECONNRESET: 'The server closed the connection.',
	ETIMEDOUT: 'The connection timed out.',
	EHOSTUNREACH: 'The host is unreachable.',
	ENETUNREACH: 'The network is unreachable.',
	EPROTO: 'The TLS handshake failed. Check that the port speaks https.',
};

class RequestError extends Error {
	constructor(message, code) {
		super(message);
		this.code = code;
	}
}

function explain(error, url) {
	if (error instanceof RequestError) {
		return error;
	}
	const code = error.code;
	if (CERTIFICATE_ERRORS[code]) {
		return new RequestError(`${CERTIFICATE_ERRORS[code]} (${code})\nIf you trust this server, add # @insecure above the request.`, code);
	}
	const known = NETWORK_ERRORS[code];
	return new RequestError(known ? `${known} (${code}, ${url.host})` : `${error.message}${code ? ` (${code})` : ''}`, code);
}

const defaultPort = url => Number(url.port || (url.protocol === 'https:' ? 443 : 80));
const hostname = url => url.hostname.replace(/^\[|\]$/g, '');

// The proxy of the environment for the URL, else undefined. Loopback never goes through one.
function proxyFor(url, env) {
	const host = hostname(url).toLowerCase();
	if (host === 'localhost' || host === '::1' || host.endsWith('.localhost') || (net.isIPv4(host) && host.startsWith('127.'))) {
		return;
	}
	const port = defaultPort(url);
	for (let entry of (env.no_proxy ?? env.NO_PROXY ?? '').split(',')) {
		entry = entry.trim().toLowerCase();
		if (entry === '*') {
			return;
		}
		const colon = entry.lastIndexOf(':');
		if (colon > 0 && /^\d+$/.test(entry.slice(colon + 1)) && !entry.slice(0, colon).includes(':')) {
			if (Number(entry.slice(colon + 1)) !== port) {
				continue;
			}
			entry = entry.slice(0, colon);
		}
		entry = entry.replace(/^\*?\./, '');
		if (entry && (host === entry || host.endsWith(`.${entry}`))) {
			return;
		}
	}
	const value = url.protocol === 'https:'
		? env.https_proxy ?? env.HTTPS_PROXY ?? env.all_proxy ?? env.ALL_PROXY
		// HTTP_PROXY in capitals can be set by a CGI request header.
		: env.http_proxy ?? (env.REQUEST_METHOD ? undefined : env.HTTP_PROXY) ?? env.all_proxy ?? env.ALL_PROXY;
	if (!value) {
		return;
	}
	let proxy;
	try {
		proxy = new URL(value.includes('://') ? value : `http://${value}`);
	} catch {
		throw new RequestError('The proxy address in the environment is not a URL.');
	}
	if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
		throw new RequestError(`The ${proxy.protocol.slice(0, -1)} proxy of the environment is not supported.`);
	}
	return proxy;
}

const proxyAuthorization = proxy => (proxy.username
	? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
	: undefined);

function connectSocket(url, verify) {
	const secure = url.protocol === 'https:';
	const options = { host: hostname(url), port: defaultPort(url) };
	return secure
		? tls.connect({ ...options, servername: net.isIP(options.host) ? undefined : options.host, rejectUnauthorized: verify, ALPNProtocols: ['http/1.1'] })
		: net.connect(options);
}

// A TLS connection to the target through the proxy's CONNECT tunnel.
function tunnel(url, proxy, insecure, signal) {
	return new Promise((resolve, reject) => {
		const socket = connectSocket(proxy, true);
		const abort = () => {
			socket.destroy();
			reject(signal.reason);
		};
		signal.addEventListener('abort', abort, { once: true });
		const fail = error => {
			signal.removeEventListener('abort', abort);
			socket.destroy();
			reject(error);
		};
		socket.on('error', error => fail(new RequestError(`The proxy ${proxy.host} failed: ${error.message}`, error.code)));
		const host = `${url.hostname}:${defaultPort(url)}`;
		const authorization = proxyAuthorization(proxy);
		socket.write(`CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n${authorization ? `Proxy-Authorization: ${authorization}\r\n` : ''}\r\n`);
		let answer = Buffer.alloc(0);
		const read = chunk => {
			answer = Buffer.concat([answer, chunk]);
			const end = answer.indexOf('\r\n\r\n');
			if (end < 0) {
				if (answer.length > 16 * 1024) {
					fail(new RequestError(`The proxy ${proxy.host} did not answer CONNECT.`));
				}
				return;
			}
			socket.removeListener('data', read);
			const status = /^HTTP\/1\.\d (\d{3})/.exec(answer.toString('latin1', 0, 16))?.[1];
			if (status !== '200') {
				return fail(new RequestError(`The proxy ${proxy.host} refused the tunnel${status ? ` with ${status}` : ''}.`));
			}
			const secure = tls.connect({ socket, servername: net.isIP(hostname(url)) ? undefined : hostname(url), host: hostname(url), rejectUnauthorized: !insecure, ALPNProtocols: ['http/1.1'] });
			secure.once('error', fail);
			secure.once('secureConnect', () => {
				signal.removeEventListener('abort', abort);
				secure.removeListener('error', fail);
				resolve(secure);
			});
		};
		socket.on('data', read);
	});
}

function headerObject(headers) {
	const grouped = new Map();
	for (const [name, value] of headers) {
		const key = name.toLowerCase();
		const entry = grouped.get(key) ?? [name, []];
		entry[1].push(value);
		grouped.set(key, entry);
	}
	return [...grouped.values()].map(([name, values]) => [name, values.length === 1 ? values[0] : values]);
}

// One exchange without redirects. Resolves with Node's response once its head is in.
async function exchange(current, options) {
	const { url, method, body, insecure, signal } = current;
	const proxy = proxyFor(url, options.env);
	const secure = url.protocol === 'https:';
	const headers = current.headers.filter(([name]) => !['content-length', 'transfer-encoding'].includes(name.toLowerCase()));
	const has = name => headers.some(([key]) => key.toLowerCase() === name);
	if (!has('user-agent')) {
		headers.push(['User-Agent', USER_AGENT]);
	}
	if (!has('accept')) {
		headers.push(['Accept', '*/*']);
	}
	if (body !== undefined || ['POST', 'PUT', 'PATCH'].includes(method)) {
		headers.push(['Content-Length', String(body?.length ?? 0)]);
	}
	if (!has('host')) {
		headers.push(['Host', url.host]);
	}
	let socket;
	let path = `${url.pathname}${url.search}`;
	if (proxy && secure) {
		socket = await tunnel(url, proxy, insecure, signal);
	} else if (proxy) {
		socket = connectSocket(proxy, true);
		path = `${url.protocol}//${url.host}${path}`;
		const authorization = proxyAuthorization(proxy);
		if (authorization) {
			headers.push(['Proxy-Authorization', authorization]);
		}
	} else {
		socket = connectSocket(url, !insecure);
	}
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const request = http.request({ host: hostname(url), port: defaultPort(url), method, path, createConnection: () => socket });
		const abort = () => {
			request.destroy();
			socket.destroy();
			reject(signal.reason);
		};
		signal.addEventListener('abort', abort, { once: true });
		const fail = error => {
			socket.destroy();
			reject(error);
		};
		socket.on('error', fail);
		request.on('error', fail);
		request.on('response', response => {
			signal.removeEventListener('abort', abort);
			resolve({ response, socket, proxy: proxy?.host });
		});
		try {
			for (const [name, value] of headerObject(headers)) {
				request.setHeader(name, value);
			}
			request.end(body);
		} catch (error) {
			fail(error);
		}
	});
}

const pairs = raw => {
	const list = [];
	for (let i = 0; i + 1 < raw.length; i += 2) {
		list.push([raw[i], raw[i + 1]]);
	}
	return list;
};

function decoder(encoding) {
	switch (encoding?.trim().toLowerCase()) {
		case 'gzip':
		case 'x-gzip':
			return zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
		case 'deflate':
			return zlib.createInflate({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
		case 'br':
			return zlib.createBrotliDecompress({ finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH });
		default:
			return undefined;
	}
}

const isStream = type => /^(text\/event-stream|application\/x-ndjson|application\/stream\+json|application\/jsonl)/i.test(type ?? '');

// Reads the body up to the cap, telling `onData` of each chunk. A cancel keeps what arrived.
function readBody(response, socket, options, timer) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		let wire = 0;
		let done = false;
		const encoding = response.headers['content-encoding'];
		const inflate = decoder(encoding);
		const source = inflate ?? response;
		const { signal } = options;
		const finish = (result, error) => {
			if (done) {
				return;
			}
			done = true;
			timer.stop();
			signal.removeEventListener('abort', abort);
			response.destroy();
			socket.destroy();
			if (error) {
				reject(error);
			} else {
				resolve({ body: Buffer.concat(chunks), wireSize: wire, decoded: inflate !== undefined, truncated: false, ...result });
			}
		};
		const abort = () => finish({ interrupted: signal.reason?.message ?? 'Cancelled.' });
		if (signal.aborted) {
			return abort();
		}
		signal.addEventListener('abort', abort, { once: true });
		response.on('data', chunk => {
			wire += chunk.length;
			timer.idle();
			if (inflate && !done) {
				inflate.write(chunk);
			}
		});
		source.on('data', chunk => {
			if (done) {
				return;
			}
			const room = options.maxBytes - size;
			const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
			chunks.push(kept);
			size += kept.length;
			options.onData?.(kept);
			if (chunk.length > room) {
				finish({ truncated: true });
			}
		});
		response.on('end', () => (inflate ? inflate.end() : finish({})));
		inflate?.on('end', () => finish({}));
		inflate?.on('error', () => finish({ interrupted: `The ${encoding} body could not be decompressed.` }));
		const broken = () => finish({ interrupted: 'The connection closed before the body ended.' });
		response.on('aborted', broken);
		response.on('error', broken);
		// Bun reports a cut chunked body only by closing.
		response.on('close', () => {
			if (!response.complete) {
				broken();
			}
		});
	});
}

// request: { method, url: URL, headers, body }. options: { insecure, followRedirects, timeoutMs, maxBytes, signal,
// secrets, env, onHead(head), onData(chunk) }
async function send(request, options) {
	const env = options.env ?? process.env;
	const controller = new AbortController();
	const outer = options.signal;
	const cancel = () => controller.abort(new RequestError('Cancelled.', 'CANCELLED'));
	if (outer?.aborted) {
		cancel();
	}
	outer?.addEventListener('abort', cancel, { once: true });
	const timeoutMs = options.timeoutMs ?? 30_000;
	let handle;
	let streaming = false;
	const expire = message => () => controller.abort(new RequestError(message, 'TIMEOUT'));
	const timer = {
		stop: () => clearTimeout(handle),
		// A stream may stay silent for as long as the person waits for it.
		idle: () => {
			clearTimeout(handle);
			if (!streaming) {
				handle = setTimeout(expire(`Nothing arrived for ${timeoutMs / 1000} s.`), timeoutMs);
			}
		},
	};
	handle = setTimeout(expire(`No response in ${timeoutMs / 1000} s.`), timeoutMs);

	const started = Date.now();
	const origin = request.url.origin;
	const redirects = [];
	let current = { ...request, insecure: Boolean(options.insecure), signal: controller.signal };
	try {
		for (;;) {
			const { response, socket, proxy } = await exchange(current, { env }).catch(error => {
				throw explain(error, current.url);
			});
			const status = response.statusCode;
			const location = response.headers.location;
			let note;
			if (options.followRedirects !== false && location && [301, 302, 303, 307, 308].includes(status)) {
				let next;
				try {
					next = new URL(location, current.url);
				} catch {
					next = undefined;
				}
				const rewrite = status === 303 ? current.method !== 'HEAD' : (status === 301 || status === 302) && current.method === 'POST';
				const crossOrigin = next && next.origin !== current.url.origin;
				if (!next || (next.protocol !== 'http:' && next.protocol !== 'https:')) {
					note = 'The redirect was not followed: its Location is not an http URL.';
				} else if (redirects.length >= MAX_REDIRECTS) {
					note = `The redirect was not followed: there were ${MAX_REDIRECTS} already.`;
				} else if (crossOrigin && !rewrite && current.body?.length) {
					note = `The redirect was not followed: it would send the body to another origin, ${next.origin}.`;
				} else {
					next.username = '';
					next.password = '';
					let headers = current.headers;
					const dropped = [];
					if (rewrite) {
						headers = headers.filter(([name]) => !/^content-/i.test(name));
					}
					if (crossOrigin) {
						const secrets = (options.secrets ?? []).filter(secret => secret.length >= 3);
						headers = headers.filter(([name, value]) => {
							const drop = CREDENTIAL_HEADER.test(name) || name.toLowerCase() === 'host' || secrets.some(secret => value.includes(secret));
							if (drop && name.toLowerCase() !== 'host') {
								dropped.push(name);
							}
							return !drop;
						});
					}
					redirects.push({ status, from: current.url.href, to: next.href, dropped });
					current = {
						...current,
						url: next,
						headers,
						method: rewrite && current.method !== 'HEAD' ? 'GET' : current.method,
						body: rewrite ? undefined : current.body,
						// The person accepted the certificate of the origin they wrote, not of any other.
						insecure: current.insecure && next.origin === origin,
					};
					response.destroy();
					socket.destroy();
					continue;
				}
			}
			const head = {
				status,
				statusText: response.statusMessage,
				httpVersion: response.httpVersion,
				headers: pairs(response.rawHeaders),
				url: current.url.href,
				method: current.method,
				redirects,
				note,
				proxy,
				insecure: current.insecure && current.url.protocol === 'https:',
				firstByteMs: Date.now() - started,
			};
			streaming = isStream(response.headers['content-type']);
			timer.idle();
			options.onHead?.(head);
			const result = await readBody(response, socket, { ...options, maxBytes: options.maxBytes ?? 10 * 1024 * 1024, signal: controller.signal }, timer);
			return { ...head, ...result, streaming, totalMs: Date.now() - started };
		}
	} finally {
		timer.stop();
		outer?.removeEventListener('abort', cancel);
	}
}

module.exports = { send, proxyFor, isStream, RequestError, USER_AGENT };
