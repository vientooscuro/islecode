'use strict';
// Secret-looking strings are assembled at run time, so that no scanner of this repository flags them.
const zlib = require('zlib');

/** A repeatable random-looking word over `alphabet`. */
function noise(length, alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789', seed = 7) {
	let state = seed;
	let out = '';
	for (let i = 0; i < length; i++) {
		state = (state * 48271) % 2147483647;
		out += alphabet[state % alphabet.length];
	}
	return out;
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

function checksummed(prefix, seed) {
	const body = noise(30, undefined, seed);
	let crc = zlib.crc32 ? zlib.crc32(body) : require('../lib/detect').crc32(body);
	let sum = '';
	for (let i = 0; i < 6; i++) {
		sum = BASE62[crc % 62] + sum;
		crc = Math.floor(crc / 62);
	}
	return prefix + body + sum;
}

const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

module.exports = {
	noise,
	b64,
	githubToken: (seed = 11) => checksummed('gh' + 'p_', seed),
	npmToken: () => checksummed('npm' + '_', 13),
	awsKey: () => 'AK' + 'IA' + noise(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'),
	stripeLive: () => 'sk_' + 'live_' + noise(24),
	password: () => noise(10, undefined, 5) + '9!' + noise(4, undefined, 9),
};
