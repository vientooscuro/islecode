'use strict';
// Events out of a file or a piece of text of any size: read in chunks from the end, newest first, so the last events
// of a gigabyte are on screen without reading the rest, and only the window stays in memory.

const fs = require('fs/promises');
const { constants } = require('fs');
const { parseLine } = require('./parse');
const { stripAnsi } = require('./clean');

const CHUNK = 256 * 1024;
const MAX_LINE = 8 * 1024 * 1024;
// A pipe in a log's place must not block the open.
const READ = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const MAX_CONTINUATION = 500;
const NEWLINE = 10;

const tick = () => new Promise(resolve => setImmediate(resolve));

/** A source of bytes: a file, or text held in memory (the clipboard, a terminal selection). */
async function openFile(path) {
	const handle = await fs.open(path, READ);
	const stat = await handle.stat();
	if (!stat.isFile()) {
		await handle.close();
		throw new Error('Only a regular file can be read as a log.');
	}
	return {
		size: stat.size,
		ino: stat.ino,
		async read(start, end) {
			const buffer = Buffer.allocUnsafe(end - start);
			let done = 0;
			while (done < buffer.length) {
				const { bytesRead } = await handle.read(buffer, done, buffer.length - done, start + done);
				if (!bytesRead) {
					break;
				}
				done += bytesRead;
			}
			return buffer.subarray(0, done);
		},
		close: () => handle.close(),
	};
}

function openText(text) {
	const buffer = Buffer.from(stripAnsi(text));
	return { size: buffer.length, ino: 0, read: async (start, end) => buffer.subarray(start, end), close: async () => {} };
}

const decode = (buffer, start, end) => {
	if (end > start && buffer[end - 1] === 13) {
		end--;
	}
	const line = buffer.toString('utf8', start, Math.min(end, start + MAX_LINE));
	return line.includes('\x1b') ? stripAnsi(line) : line;
};

/** Whether lines without a time or a level belong to the event before them: yes in a log that has event headers. */
async function isStrict(source) {
	const head = (await source.read(0, Math.min(source.size, 32 * 1024))).toString('utf8');
	const tail = source.size > head.length ? (await source.read(Math.max(0, source.size - 32 * 1024), source.size)).toString('utf8') : '';
	return `${head}\n${tail}`.split('\n').slice(0, 400).some(line => parseLine(stripAnsi(line.trimEnd())) !== null);
}

const belongsAbove = (line, strict) => strict || /^(\s|at |Caused by|\.\.\. \d)/.test(line);

/** The events a header line starts, oldest first; the lines after it belong to the last. */
function makeEvents(header, line, offset, rest) {
	if (Array.isArray(header)) {
		return header.map((event, record) => Object.assign(event, { offset, record, lines: record === header.length - 1 ? [event.raw, ...rest.slice(1)] : [event.raw] }));
	}
	const event = header ?? { format: 'raw', time: null, level: null, logger: null, message: line, fields: new Map(), stack: null };
	event.offset = offset;
	event.lines = rest;
	return [event];
}

const pushNewestFirst = (batch, events) => {
	for (let at = events.length - 1; at >= 0; at--) {
		batch.push(events[at]);
	}
};

/**
 * Batches of events, newest first, down to the start of the source. `skip(line)` drops an event of one line unparsed.
 * Each batch carries `reached`, the offset the reading has got to.
 */
async function* backward(source, { strict, skip, end = source.size }) {
	let position = end;
	let carry = Buffer.alloc(0);
	let below = [];
	while (position > 0) {
		const start = Math.max(0, position - CHUNK);
		const chunk = await source.read(start, position);
		const buffer = carry.length ? Buffer.concat([chunk, carry]) : chunk;
		const batch = [];
		let lineEnd = buffer.length;
		// The newline that ends the source is not an empty line.
		if (position === end && lineEnd && buffer[lineEnd - 1] === NEWLINE) {
			lineEnd--;
		}
		for (;;) {
			const newline = lineEnd > 0 ? buffer.lastIndexOf(NEWLINE, lineEnd - 1) : -1;
			if (newline < 0 && start > 0) {
				break;
			}
			const lineStart = newline + 1;
			const line = decode(buffer, lineStart, lineEnd);
			const offset = start + lineStart;
			// Only a line that is a whole event on its own may be dropped unread: any other may be part of one.
			const header = skip && below.length === 0 && line.startsWith('{') && line.endsWith('}') && skip(line) ? undefined : parseLine(line);
			if (header === undefined) {
				// Dropped by the filter before parsing.
			} else if (header) {
				pushNewestFirst(batch, makeEvents(header, line, offset, [line, ...below.reverse()]));
				below = [];
			} else if (line.trim() === '') {
				// Blank lines separate nothing.
			} else if (belongsAbove(line, strict) && newline >= 0) {
				if (below.length >= MAX_CONTINUATION) {
					below.shift();
				}
				below.push(line);
			} else {
				pushNewestFirst(batch, makeEvents(null, line, offset, [line, ...below.reverse()]));
				below = [];
			}
			if (newline < 0) {
				break;
			}
			lineEnd = newline;
		}
		// The start of a line that began in an earlier chunk, bounded: a line of gigabytes keeps its front only.
		carry = start > 0 ? Buffer.from(buffer.subarray(0, Math.min(Math.max(lineEnd, 0), MAX_LINE))) : Buffer.alloc(0);
		if (lineEnd > MAX_LINE) {
			carry = Buffer.from(buffer.subarray(0, MAX_LINE));
		}
		position = start;
		yield { events: batch, reached: start };
		await tick();
	}
}

/** The events from `start` to `end`, oldest first: what a followed file grew by. */
async function forward(source, { strict, start, end }) {
	const buffer = await source.read(start, end);
	const events = [];
	let last;
	for (let at = 0; at < buffer.length; ) {
		let newline = buffer.indexOf(NEWLINE, at);
		newline = newline < 0 ? buffer.length : newline;
		const line = decode(buffer, at, newline);
		const header = parseLine(line);
		if (header || (line.trim() !== '' && (!last || !belongsAbove(line, strict)))) {
			for (const event of makeEvents(header, line, start + at, [line])) {
				events.push((last = event));
			}
		} else if (line.trim() !== '' && last.lines.length <= MAX_CONTINUATION) {
			last.lines.push(line);
		}
		at = newline + 1;
	}
	return events;
}

/** The one-based line of `offset`, counted in chunks. */
async function lineOf(source, offset) {
	let line = 1;
	for (let start = 0; start < offset; start += CHUNK * 4) {
		const chunk = await source.read(start, Math.min(offset, start + CHUNK * 4));
		for (let at = chunk.indexOf(NEWLINE); at >= 0; at = chunk.indexOf(NEWLINE, at + 1)) {
			line++;
		}
		await tick();
	}
	return line;
}

/**
 * The events of several sources merged by time, newest first. An event without a time takes the one of the event
 * after it in its own source. `visit(event)` returns false to stop.
 */
async function mergeBackward(sources, options, visit, { cancelled = () => false, progress } = {}) {
	const heads = sources.map((source, file) => ({ file, iterator: backward(source.source, { ...options, strict: source.strict }), events: [], at: 0, time: Infinity, done: false, reached: source.source.size }));
	const fill = async head => {
		while (!head.done && head.at >= head.events.length) {
			if (cancelled()) {
				return;
			}
			const next = await head.iterator.next();
			if (next.done) {
				head.done = true;
				return;
			}
			head.events = next.value.events;
			head.at = 0;
			head.reached = next.value.reached;
			progress?.(head.file, head.reached);
		}
	};
	for (;;) {
		let best;
		let bestTime = -Infinity;
		for (const head of heads) {
			await fill(head);
			if (head.at < head.events.length) {
				const time = head.events[head.at].time ?? head.time;
				if (!best || time > bestTime) {
					best = head;
					bestTime = time;
				}
			}
		}
		if (!best || cancelled()) {
			break;
		}
		const event = best.events[best.at++];
		event.file = best.file;
		event.order = bestTime;
		best.time = bestTime;
		if (visit(event) === false) {
			break;
		}
	}
	return heads.map(head => ({ reached: head.at < head.events.length ? head.events[head.at].offset : head.reached, complete: head.done && head.at >= head.events.length }));
}

module.exports = { READ, openFile, openText, backward, forward, mergeBackward, lineOf, isStrict, tick };
