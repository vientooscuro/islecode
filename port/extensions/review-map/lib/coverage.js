'use strict';
// Which changed lines no test ran, from a coverage report already on disk (lcov, Cobertura, Istanbul). Nothing
// is run. A report older than the source says nothing about it, since its line numbers may have shifted.
const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { lineSplitter } = require('./patch');

const CANDIDATES = ['lcov.info', 'coverage/lcov.info', 'coverage-final.json', 'coverage/coverage-final.json', 'coverage.xml', 'coverage/coverage.xml', 'coverage/cobertura-coverage.xml', 'target/llvm-cov/lcov.info', 'target/lcov.info'];
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRY = 8 * 1024 * 1024;

/** `1–3, 7`, cut after twenty ranges. */
function ranges(lines) {
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		const from = lines[i];
		while (lines[i + 1] === lines[i] + 1) {
			i++;
		}
		out.push(from === lines[i] ? `${from}` : `${from}–${lines[i]}`);
	}
	return out.length > 20 ? `${out.slice(0, 20).join(', ')} and more` : out.join(', ');
}

const hit = (hits, line, count) => hits.set(line, Math.max(count, hits.get(line) ?? 0));

/** Each reader takes text in chunks and calls `done(file, hits)` for every complete record. */
const READERS = {
	info(done) {
		let file;
		let hits;
		const lines = lineSplitter(line => {
			if (line.startsWith('SF:')) {
				file = line.slice(3);
				hits = new Map();
			} else if (file && line.startsWith('DA:')) {
				const [number, count] = line.slice(3).split(',');
				hit(hits, Number(number), Number(count));
			} else if (file && line === 'end_of_record') {
				done(file, hits);
				file = undefined;
			}
		});
		return chunk => lines.write(chunk);
	},
	xml(done) {
		// By tag, not by line: a report may be one line.
		const decoder = new StringDecoder('utf8');
		let rest = '';
		let file;
		let hits;
		return chunk => {
			const parts = (rest + decoder.write(chunk)).split('>');
			rest = parts.pop().slice(-64 * 1024);
			for (const part of parts) {
				const tag = part.slice(part.lastIndexOf('<') + 1);
				if (tag.startsWith('class ')) {
					file = /\bfilename="([^"]*)"/.exec(tag)?.[1].replace(/&amp;/g, '&');
					hits = new Map();
				} else if (file && tag.startsWith('line ')) {
					const number = /\bnumber="(\d+)"/.exec(tag);
					const count = /\bhits="(\d+)"/.exec(tag);
					if (number && count) {
						hit(hits, Number(number[1]), Number(count[1]));
					}
				} else if (file && tag === '/class') {
					done(file, hits);
					file = undefined;
				}
			}
		};
	},
	/** `{"<file>": {...}, ...}`: each value is cut out and parsed alone. */
	json(done, wants) {
		const decoder = new StringDecoder('utf8');
		const interesting = /["{}[\]]/g;
		let depth = 0;
		let inString = false;
		let escaped = false;
		let key = '';
		let value = '';
		let keeping = false;
		return chunk => {
			const text = decoder.write(chunk);
			let from = 0;
			for (let i = 0; i < text.length; i++) {
				if (inString) {
					const char = text[i];
					if (escaped) {
						escaped = false;
					} else if (char === '\\') {
						escaped = true;
					} else if (char === '"') {
						inString = false;
						if (depth === 1) {
							key += text.slice(from, i);
						}
					}
					continue;
				}
				interesting.lastIndex = i;
				const next = interesting.exec(text);
				if (!next) {
					break;
				}
				i = next.index;
				const char = text[i];
				if (char === '"') {
					inString = true;
					if (depth === 1) {
						key = '';
						from = i + 1;
					}
				} else if (char === '{' || char === '[') {
					if (++depth === 2) {
						keeping = wants(key.replace(/\\\\/g, '\\'));
						value = '';
						from = i;
					}
				} else if (--depth === 1 && keeping) {
					value += text.slice(from, i + 1);
					keeping = false;
					try {
						const { statementMap, s } = JSON.parse(value);
						const hits = new Map();
						for (const [id, at] of Object.entries(statementMap)) {
							hit(hits, at.start.line, s[id]);
						}
						done(key.replace(/\\\\/g, '\\'), hits);
					} catch {
						// Not an Istanbul entry.
					}
				}
			}
			// A string or value that goes on in the next chunk.
			if (depth === 1 && inString) {
				key = (key + text.slice(from)).slice(0, 4096);
			} else if (depth >= 2 && keeping) {
				value += text.slice(from);
				keeping = value.length <= MAX_ENTRY;
			}
		};
	},
};

async function read(file, reader, { signal, maxBytes }) {
	for await (const chunk of fs.createReadStream(file, { end: maxBytes - 1, signal })) {
		reader(chunk);
	}
}

/**
 * `wanted`: path relative to `root` to `{ lines, mtime }`. Returns path to `{ total, missed }` over the lines the
 * report counts as code; a file no fresh report names is left out. The newest report of a file wins.
 */
async function coverageOf(root, wanted, { signal, maxBytes = MAX_BYTES } = {}) {
	const result = new Map();
	if (!wanted.size) {
		return result;
	}
	const reports = CANDIDATES.map(name => {
		const file = path.join(root, name);
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		return stat?.isFile() ? { file, mtime: stat.mtimeMs } : undefined;
	}).filter(Boolean).sort((a, b) => b.mtime - a.mtime);
	for (const report of reports) {
		// A report names files by absolute path or from the folder it ran in.
		const resolve = name => path.relative(root, path.resolve(root, name)).split(path.sep).join('/');
		const fresh = file => !result.has(file) && wanted.has(file) && wanted.get(file).mtime <= report.mtime;
		if (![...wanted.keys()].some(fresh)) {
			continue;
		}
		const records = new Map();
		const done = (name, hits) => {
			const file = resolve(name);
			if (fresh(file)) {
				const merged = records.get(file) ?? new Map();
				hits.forEach((count, line) => hit(merged, line, count));
				records.set(file, merged);
			}
		};
		const kind = path.extname(report.file).slice(1);
		try {
			await read(report.file, READERS[kind](done, name => fresh(resolve(name))), { signal, maxBytes });
		} catch (error) {
			if (signal?.aborted) {
				throw error;
			}
			// Being rewritten or unreadable: what was read whole stands.
		}
		for (const [file, hits] of records) {
			const counted = wanted.get(file).lines.filter(line => hits.has(line));
			result.set(file, { total: counted.length, missed: counted.filter(line => hits.get(line) === 0) });
		}
	}
	return result;
}

module.exports = { coverageOf, ranges };
