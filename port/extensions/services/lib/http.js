'use strict';
// Asked for only when the person wants a browser: does this port speak HTTP, plain or TLS.

const http = require('http');
const https = require('https');
const net = require('net');

const hostFor = bound => (!bound || bound === '*' || bound === '0.0.0.0' || bound === '::' || bound === '::1' || bound.startsWith('127.') ? 'localhost' : bound);

const urlFor = (port, bound, scheme = 'http') => {
	const host = hostFor(bound);
	return `${scheme}://${host.includes(':') ? `[${host}]` : host}:${port}`;
};

function answers(module, host, port, timeout) {
	return new Promise(resolve => {
		// Only asks whether something speaks TLS here: a development certificate is self-signed.
		const request = module.request({ host, port, method: 'HEAD', path: '/', timeout, rejectUnauthorized: false, agent: false }, response => {
			response.resume();
			request.destroy();
			resolve(true);
		});
		request.on('timeout', () => request.destroy());
		request.on('error', () => resolve(false));
		request.on('close', () => resolve(false));
		request.end();
	});
}

/** The URL of the port when it answers like HTTP, else `undefined`. */
async function probe(port, bound, timeout = 1500) {
	const host = hostFor(bound);
	if (await answers(http, host, port, timeout)) {
		return urlFor(port, bound);
	}
	return (await answers(https, host, port, timeout)) ? urlFor(port, bound, 'https') : undefined;
}

/** True when the port cannot be listened on: somebody holds it, even if they cannot be seen. */
function taken(port) {
	return new Promise(resolve => {
		const server = net.createServer();
		server.once('error', error => resolve(error.code === 'EADDRINUSE' || error.code === 'EACCES'));
		server.listen(port, () => server.close(() => resolve(false)));
	});
}

module.exports = { probe, urlFor, taken };
