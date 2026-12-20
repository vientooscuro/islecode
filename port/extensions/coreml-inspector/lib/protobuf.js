'use strict';
// The protobuf wire format, read two ways: a decoded buffer for small messages (a model's description), and a walk
// over a file by position for large ones, so that the weights of a model are skipped, never read.
const fs = require('node:fs');

const VARINT = 0;
const FIXED64 = 1;
const BYTES = 2;
const FIXED32 = 5;

class ProtobufError extends Error {}

/** A varint at `pos` of `bytes`: the value as a Number (int64 two's complement for 10-byte negatives) and the next position. */
function varint(bytes, pos, end = bytes.length) {
	let lo = 0;
	let hi = 0;
	let shift = 0;
	for (let i = 0; i < 10; i++) {
		if (pos >= end) {
			throw new ProtobufError('truncated varint');
		}
		const byte = bytes[pos++];
		if (shift < 28) {
			lo |= (byte & 0x7f) << shift;
		} else if (shift === 28) {
			lo |= (byte & 0x0f) << 28;
			hi |= (byte & 0x7f) >> 4;
		} else {
			hi |= (byte & 0x7f) << (shift - 32);
		}
		shift += 7;
		if ((byte & 0x80) === 0) {
			return { value: toNumber(lo >>> 0, hi >>> 0), next: pos };
		}
	}
	throw new ProtobufError('varint longer than 10 bytes');
}

function toNumber(lo, hi) {
	if (hi & 0x80000000) {
		return -((~hi >>> 0) * 0x100000000 + (~lo >>> 0) + 1);
	}
	return hi * 0x100000000 + lo;
}

/** The fields of a message in `bytes[start, end)`: { field, wire, value } for numbers, { field, wire, start, end } for bytes. */
function* fields(bytes, start = 0, end = bytes.length) {
	let pos = start;
	while (pos < end) {
		const key = varint(bytes, pos, end);
		pos = key.next;
		const field = Math.floor(key.value / 8);
		const wire = key.value & 7;
		if (field === 0) {
			throw new ProtobufError('field number 0');
		}
		if (wire === VARINT) {
			const value = varint(bytes, pos, end);
			pos = value.next;
			yield { field, wire, value: value.value };
		} else if (wire === BYTES) {
			const length = varint(bytes, pos, end);
			const from = length.next;
			const to = from + length.value;
			if (length.value < 0 || to > end) {
				throw new ProtobufError(`field ${field} runs past its message`);
			}
			pos = to;
			yield { field, wire, start: from, end: to };
		} else if (wire === FIXED32) {
			if (pos + 4 > end) {
				throw new ProtobufError('truncated fixed32');
			}
			yield { field, wire, value: pos, start: pos, end: pos + 4 };
			pos += 4;
		} else if (wire === FIXED64) {
			if (pos + 8 > end) {
				throw new ProtobufError('truncated fixed64');
			}
			yield { field, wire, value: pos, start: pos, end: pos + 8 };
			pos += 8;
		} else {
			throw new ProtobufError(`wire type ${wire} is not supported`);
		}
	}
}

/** A message decoded into arrays of its fields by number, for the handful of small messages read whole. */
class Message {
	constructor(bytes, start = 0, end = bytes.length) {
		this.bytes = bytes;
		this.byField = new Map();
		for (const entry of fields(bytes, start, end)) {
			const list = this.byField.get(entry.field);
			if (list) {
				list.push(entry);
			} else {
				this.byField.set(entry.field, [entry]);
			}
		}
	}

	has(field) {
		return this.byField.has(field);
	}

	all(field) {
		return this.byField.get(field) ?? [];
	}

	last(field) {
		const list = this.byField.get(field);
		return list?.[list.length - 1];
	}

	int(field, fallback = 0) {
		const entry = this.last(field);
		return entry?.wire === VARINT ? entry.value : fallback;
	}

	bool(field) {
		return this.int(field) !== 0;
	}

	string(field) {
		const entry = this.last(field);
		return entry?.wire === BYTES ? this.bytes.toString('utf8', entry.start, entry.end) : undefined;
	}

	strings(field) {
		return this.all(field).filter(entry => entry.wire === BYTES).map(entry => this.bytes.toString('utf8', entry.start, entry.end));
	}

	message(field) {
		const entry = this.last(field);
		return entry?.wire === BYTES ? new Message(this.bytes, entry.start, entry.end) : undefined;
	}

	messages(field) {
		return this.all(field).filter(entry => entry.wire === BYTES).map(entry => new Message(this.bytes, entry.start, entry.end));
	}

	/** Repeated int64: packed (one bytes field) or not. */
	ints(field) {
		const out = [];
		for (const entry of this.all(field)) {
			if (entry.wire === VARINT) {
				out.push(entry.value);
			} else if (entry.wire === BYTES) {
				for (let pos = entry.start; pos < entry.end; ) {
					const value = varint(this.bytes, pos, entry.end);
					out.push(value.value);
					pos = value.next;
				}
			}
		}
		return out;
	}

	double(field) {
		const entry = this.last(field);
		return entry?.wire === FIXED64 ? this.bytes.readDoubleLE(entry.start) : undefined;
	}

	float(field) {
		const entry = this.last(field);
		return entry?.wire === FIXED32 ? this.bytes.readFloatLE(entry.start) : undefined;
	}
}

const WINDOW = 16 * 1024;

/**
 * Positional reads of a file through one small window, so that a walk over a message's field headers reads a few
 * kilobytes around each header and jumps over the bodies it skips.
 */
class FileSource {
	static async open(file) {
		const handle = await fs.promises.open(file, 'r');
		try {
			const { size } = await handle.stat();
			return new FileSource(handle, size);
		} catch (error) {
			await handle.close();
			throw error;
		}
	}

	constructor(handle, size) {
		this.handle = handle;
		this.size = size;
		this.windowStart = 0;
		this.window = Buffer.alloc(0);
		this.reads = 0;
		this.bytesRead = 0;
	}

	async close() {
		await this.handle.close();
	}

	async fill(pos, length) {
		const size = Math.min(Math.max(length, WINDOW), this.size - pos);
		const buffer = Buffer.allocUnsafe(size);
		const { bytesRead } = await this.handle.read(buffer, 0, size, pos);
		this.reads++;
		this.bytesRead += bytesRead;
		this.windowStart = pos;
		this.window = buffer.subarray(0, bytesRead);
	}

	/** `length` bytes at `pos`, at most `cap` of them read at once. */
	async bytes(pos, length) {
		if (pos < 0 || pos + length > this.size) {
			throw new ProtobufError('read past the end of the file');
		}
		if (pos < this.windowStart || pos + length > this.windowStart + this.window.length) {
			await this.fill(pos, length);
		}
		return this.window.subarray(pos - this.windowStart, pos - this.windowStart + length);
	}

	async varint(pos, end) {
		const head = await this.bytes(pos, Math.min(10, end - pos, this.size - pos));
		const result = varint(head, 0, head.length);
		return { value: result.value, next: pos + result.next };
	}

	/** The field headers of the message at [start, end): { field, wire, start, end } or { field, wire, value }. */
	async *fields(start, end) {
		let pos = start;
		while (pos < end) {
			const key = await this.varint(pos, end);
			pos = key.next;
			const field = Math.floor(key.value / 8);
			const wire = key.value & 7;
			if (field === 0) {
				throw new ProtobufError('field number 0');
			}
			if (wire === VARINT) {
				const value = await this.varint(pos, end);
				pos = value.next;
				yield { field, wire, value: value.value };
			} else if (wire === BYTES) {
				const length = await this.varint(pos, end);
				const from = length.next;
				const to = from + length.value;
				if (length.value < 0 || to > end) {
					throw new ProtobufError(`field ${field} runs past its message`);
				}
				pos = to;
				yield { field, wire, start: from, end: to };
			} else if (wire === FIXED32 || wire === FIXED64) {
				const size = wire === FIXED32 ? 4 : 8;
				yield { field, wire, start: pos, end: pos + size };
				pos += size;
			} else {
				throw new ProtobufError(`wire type ${wire} is not supported`);
			}
		}
	}

	async string(entry, max = 4096) {
		const length = Math.min(entry.end - entry.start, max);
		return (await this.bytes(entry.start, length)).toString('utf8');
	}

	/** A small message read whole into a `Message`. */
	async message(entry, max = 64 * 1024 * 1024) {
		const length = entry.end - entry.start;
		if (length > max) {
			throw new ProtobufError(`a ${length} byte message is larger than ${max} bytes`);
		}
		const buffer = Buffer.allocUnsafe(length);
		const { bytesRead } = await this.handle.read(buffer, 0, length, entry.start);
		this.reads++;
		this.bytesRead += bytesRead;
		return new Message(buffer.subarray(0, bytesRead));
	}
}

/** The same interface as FileSource over a buffer already in memory (tests, an embedded description). */
class BufferSource extends FileSource {
	constructor(buffer) {
		super(null, buffer.length);
		this.window = buffer;
	}

	async fill() {
		throw new ProtobufError('read past the end of the buffer');
	}

	async message(entry) {
		return new Message(this.window, entry.start, entry.end);
	}

	async close() {}
}

module.exports = { varint, fields, Message, FileSource, BufferSource, ProtobufError, VARINT, FIXED64, BYTES, FIXED32 };
