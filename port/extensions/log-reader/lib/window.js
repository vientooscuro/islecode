'use strict';
// The last matching events of the sources, and what a followed file adds to them.

const { mergeBackward, forward, isStrict } = require('./reader');
const { compileFilter } = require('./filter');

const LIMITS = { events: 50_000, lines: 200_000, chars: 24 * 1024 * 1024 };
const MARK = 64;

const sizeOf = event => event.lines.reduce((sum, line) => sum + Math.min(line.length, 4000), 0);
const linesOf = event => event.lines.length + (event.stack?.length ?? 0);

/** Where a source's last event starts and what is there, to read on from and to notice a rewrite. */
async function tailOf(source, offset) {
	return { offset, end: source.size, ino: source.ino, mark: Buffer.from(await source.read(offset, Math.min(source.size, offset + MARK))) };
}

async function loadWindow(sources, query, { limits = LIMITS, cancelled, progress, follow = false } = {}) {
	const filter = compileFilter(query);
	const events = [];
	const last = sources.map(() => undefined);
	let lines = 0;
	let chars = 0;
	let full = false;
	for (const source of sources) {
		source.strict ??= await isStrict(source.source);
	}
	// A followed file needs the offset of its last event, matching or not.
	const skip = filter.empty || follow ? undefined : line => !filter.mayMatch(line);
	const reached = await mergeBackward(sources, { skip }, event => {
		last[event.file] ??= event.offset;
		if (!filter.matches(event)) {
			return true;
		}
		events.push(event);
		lines += linesOf(event);
		chars += sizeOf(event);
		full = events.length >= limits.events || lines >= limits.lines || chars >= limits.chars;
		return !full;
	}, { cancelled, progress });
	events.reverse();
	const tails = [];
	for (const [file, source] of sources.entries()) {
		// With nothing parsed (all skipped) the next read starts at the end.
		tails.push(await tailOf(source.source, last[file] ?? source.source.size));
	}
	return { events, tails, truncated: full, cancelled: Boolean(cancelled?.()), reached, lines, chars };
}

/**
 * Reads what the sources grew by. `reload` when one was truncated, rotated or rewritten; otherwise the window gets
 * the new events and the count of those added.
 */
async function extendWindow(window, sources, query, limits = LIMITS) {
	const filter = compileFilter(query);
	const grown = [];
	for (const [file, { source, strict }] of sources.entries()) {
		const tail = window.tails[file];
		if (source.ino !== tail.ino || source.size < tail.end) {
			return { reload: true };
		}
		if (source.size === tail.end) {
			continue;
		}
		const mark = await source.read(tail.offset, tail.offset + tail.mark.length);
		if (!mark.equals(tail.mark) || source.size - tail.offset > 8 * 1024 * 1024) {
			return { reload: true };
		}
		// The last event is read again: its line may have been half written, or a stack trace may follow it.
		const events = await forward(source, { strict, start: tail.offset, end: source.size });
		grown.push({ file, events });
	}
	if (!grown.length) {
		return { added: 0 };
	}
	let added = 0;
	for (const { file, events } of grown) {
		const tail = window.tails[file];
		const before = window.events.length;
		window.events = window.events.filter(event => event.file !== file || event.offset < tail.offset);
		const replaced = before - window.events.length;
		let time = window.events.length ? window.events[window.events.length - 1].order : -Infinity;
		let matched = 0;
		for (const event of events) {
			event.file = file;
			time = event.order = event.time ?? time;
			if (filter.matches(event)) {
				window.events.push(event);
				matched++;
			}
		}
		added += Math.max(0, matched - replaced);
		window.tails[file] = await tailOf(sources[file].source, events.length ? events[events.length - 1].offset : tail.offset);
	}
	if (sources.length > 1) {
		window.events.sort((a, b) => a.order - b.order);
	}
	if (window.events.length > limits.events) {
		window.events.splice(0, window.events.length - limits.events);
		window.truncated = true;
	}
	return { added };
}

module.exports = { loadWindow, extendWindow, LIMITS };
