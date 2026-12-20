'use strict';
// Import Trace or Log: a saved file read into samples. An xctrace export (XML) gives signposts and log messages; NDJSON from `log show`
// or `log stream` gives signposts and log messages; any other line, a JSON line of the app's own included, is matched
// against the patterns.
const { parseLine } = require('./patterns');
const { parseNdjsonLine, parseTimestamp, SignpostPairer, FRAME_IN_MESSAGE } = require('./signpost');
const { readSignposts } = require('./trace-xml');

const LEADING_TIME = /^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:[+-]\d{2}:?\d{2}|Z)?)/;

/** 'xml', 'ndjson' or 'text', from the first characters of the file. */
function detect(text) {
	const start = text.slice(0, 512).trimStart();
	if (start.startsWith('<?xml') || start.startsWith('<trace-query-result')) return 'xml';
	// `log stream` starts with a line saying which filter it uses; the first JSON line decides.
	const first = text.slice(0, 64 * 1024).split('\n', 50).find(line => line.startsWith('{'));
	if (first && /^\{.*"(eventType|signpostType)"\s*:/.test(first) && /"eventMessage"\s*:/.test(first)) return 'ndjson';
	return 'text';
}

/**
 * The signpost filter of the settings: { subsystem, category, names: Set } where empty means any. An interval passes
 * when its subsystem, category and name match.
 */
const passes = (filter, item) => (!filter.subsystem || item.subsystem === filter.subsystem) && (!filter.category || item.category === filter.category) && (!filter.names?.size || filter.names.has(item.name));

/**
 * Reads `text` into `add(samples, t)`, t null when the line has no time; returns { kind, lines, samples, intervals, unmatched }. `pause` yields to the
 * host's other work between chunks.
 */
async function importText(text, { patterns, filter = {}, add, pause = () => new Promise(resolve => setImmediate(resolve)) }) {
	const kind = detect(text);
	const counts = { kind, lines: 0, samples: 0, intervals: 0, unmatched: 0 };
	const interval = item => {
		if (!passes(filter, item)) return;
		counts.intervals++;
		counts.samples++;
		const frame = item.frame ?? FRAME_IN_MESSAGE.exec(item.message ?? '')?.[1];
		add([{ stage: item.name, ms: item.ms, frame }], item.t);
	};
	const pairer = new SignpostPairer(interval, { maxAgeMs: Infinity });
	if (kind === 'xml') {
		const { events, intervals, messages } = await readSignposts(text, { pause });
		for (const item of intervals) interval(item);
		for (const event of events.sort((a, b) => a.time - b.time)) pairer.push(event);
		for (const item of messages) {
			if ((filter.subsystem && item.subsystem !== filter.subsystem) || (filter.category && item.category !== filter.category)) continue;
			counts.lines++;
			const samples = parseLine(patterns, item.text);
			if (!samples.length) continue;
			counts.samples += samples.length;
			add(samples, item.time);
		}
	} else {
		let begin = 0;
		while (begin < text.length) {
			let end = text.indexOf('\n', begin);
			if (end === -1) end = text.length;
			const line = text.slice(begin, end > begin && text[end - 1] === '\r' ? end - 1 : end);
			begin = end + 1;
			if (!line) continue;
			if (++counts.lines % 5000 === 0) await pause();
			const entry = kind === 'ndjson' ? parseNdjsonLine(line) : undefined;
			if (entry?.kind === 'signpost') {
				pairer.push(entry);
				continue;
			}
			const message = entry?.kind === 'log' ? entry.text : line;
			const samples = parseLine(patterns, message);
			if (!samples.length) continue;
			counts.samples += samples.length;
			add(samples, entry?.time ?? parseTimestamp(LEADING_TIME.exec(line)?.[1]) ?? null);
		}
	}
	counts.unmatched = pairer.unmatched + pairer.open.size;
	return counts;
}

module.exports = { importText, detect, passes };
