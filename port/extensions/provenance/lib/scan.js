'use strict';
// Streams a session log without turning it into strings: only the lines that hold one of the needles are handed on,
// with their place in the file.
const fs = require('fs');

const CHUNK = 4 * 1024 * 1024;
const MAX_LINE = 16 * 1024 * 1024;

class Cancelled extends Error {
	constructor() {
		super('Cancelled');
		this.name = 'Cancelled';
	}
}

const check = token => {
	if (token?.isCancellationRequested) {
		throw new Cancelled();
	}
};

// Calls onChunk(buffer of whole lines, offset of its first byte); returning true stops. Returns the offset after the
// last whole line, where a later scan of a grown file continues.
async function eachChunk(file, from, token, onChunk) {
	const handle = await fs.promises.open(file, 'r');
	try {
		const { size } = await handle.stat();
		let buffer = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(64 * 1024, size - from + 1)));
		let held = 0;
		let offset = from;
		let skipping = false;
		for (;;) {
			check(token);
			if (held === buffer.length) {
				if (buffer.length >= MAX_LINE) {
					// A record over the bound is dropped up to its end.
					offset += held;
					held = 0;
					skipping = true;
				} else {
					const next = Buffer.allocUnsafe(Math.min(MAX_LINE, Math.max(CHUNK, buffer.length * 2)));
					buffer.copy(next, 0, 0, held);
					buffer = next;
				}
			}
			const { bytesRead } = await handle.read(buffer, held, buffer.length - held, offset + held);
			if (!bytesRead) {
				return offset;
			}
			held += bytesRead;
			if (skipping) {
				const end = buffer.subarray(0, held).indexOf(10);
				const drop = end < 0 ? held : end + 1;
				buffer.copy(buffer, 0, drop, held);
				held -= drop;
				offset += drop;
				skipping = end < 0;
				if (skipping) {
					continue;
				}
			}
			const last = buffer.lastIndexOf(10, held - 1);
			if (last < 0) {
				continue;
			}
			if (onChunk(buffer.subarray(0, last + 1), offset)) {
				return offset + last + 1;
			}
			buffer.copy(buffer, 0, last + 1, held);
			held -= last + 1;
			offset += last + 1;
		}
	} finally {
		await handle.close();
	}
}

// The lines that hold any needle, in file order.
function scanLines(file, from, needles, token, onLine) {
	const patterns = needles.map(needle => Buffer.from(needle));
	return eachChunk(file, from, token, (chunk, offset) => {
		const starts = new Map();
		for (const pattern of patterns) {
			for (let at = chunk.indexOf(pattern); at >= 0; ) {
				const start = chunk.lastIndexOf(10, at) + 1;
				const end = chunk.indexOf(10, at);
				starts.set(start, end);
				at = chunk.indexOf(pattern, end + 1);
			}
		}
		for (const start of [...starts.keys()].sort((a, b) => a - b)) {
			const end = starts.get(start);
			onLine(chunk.subarray(start, end), offset + start, end - start);
		}
	});
}

async function contains(file, needle, token) {
	const pattern = Buffer.from(needle);
	let found = false;
	await eachChunk(file, 0, token, chunk => (found = chunk.includes(pattern)));
	return found;
}

async function readRecord(file, at) {
	const handle = await fs.promises.open(file, 'r');
	try {
		const buffer = Buffer.allocUnsafe(at.length);
		const { bytesRead } = await handle.read(buffer, 0, at.length, at.offset);
		return JSON.parse(buffer.toString('utf8', 0, bytesRead));
	} catch {
		return undefined;
	} finally {
		await handle.close();
	}
}

module.exports = { Cancelled, check, contains, readRecord, scanLines };
