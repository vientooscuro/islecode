'use strict';
// A reader for the old-style (OpenStep) property list that project.pbxproj is written in. It also records where each
// object of the `objects` dictionary sits in the text, so an edit can touch one object and leave the rest byte for byte.

class PlistError extends Error {
	constructor(message, line) {
		super(`${message} (line ${line})`);
		this.line = line;
	}
}

const MAX_DEPTH = 200;
const CONFLICT = /^(<{7}|={7}|>{7})( |$)/m;
// Bare strings are Xcode's own set; anything else (a dash, a space, an angle bracket) is quoted.
const BARE = /^[A-Za-z0-9_$/.]+$/;
const DELIMITER = new Set([0x20, 0x09, 0x0a, 0x0d, 0x3b, 0x2c, 0x3d, 0x28, 0x29, 0x7b, 0x7d, 0x22]);

function quote(text) {
	return BARE.test(text) ? text : `"${text.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;
}

const ESCAPES = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v' };

class Reader {
	constructor(text) {
		this.text = text;
		this.at = 0;
		this.spans = new Map();
		this.depth = 0;
	}

	fail(message) {
		let line = 1;
		for (let i = this.text.indexOf('\n'); i !== -1 && i < this.at; i = this.text.indexOf('\n', i + 1)) {
			line++;
		}
		throw new PlistError(message, line);
	}

	skip() {
		const { text } = this;
		for (;;) {
			const code = text.charCodeAt(this.at);
			if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
				this.at++;
			} else if (code === 0x2f && text.charCodeAt(this.at + 1) === 0x2a) {
				const end = text.indexOf('*/', this.at + 2);
				if (end === -1) {
					this.fail('Unterminated comment');
				}
				this.at = end + 2;
			} else if (code === 0x2f && text.charCodeAt(this.at + 1) === 0x2f) {
				const end = text.indexOf('\n', this.at);
				this.at = end === -1 ? text.length : end + 1;
			} else {
				return;
			}
		}
	}

	string() {
		const { text } = this;
		if (text.charCodeAt(this.at) === 0x22) {
			let out = '';
			let from = ++this.at;
			for (;;) {
				const code = text.charCodeAt(this.at);
				if (Number.isNaN(code)) {
					this.fail('Unterminated string');
				} else if (code === 0x22) {
					out += text.slice(from, this.at++);
					return out;
				} else if (code === 0x5c) {
					out += text.slice(from, this.at);
					const next = text[this.at + 1];
					if (next === 'U' && /^[0-9a-fA-F]{4}$/.test(text.slice(this.at + 2, this.at + 6))) {
						out += String.fromCharCode(parseInt(text.slice(this.at + 2, this.at + 6), 16));
						this.at += 6;
					} else {
						out += ESCAPES[next] ?? next;
						this.at += 2;
					}
					from = this.at;
				} else {
					this.at++;
				}
			}
		}
		const start = this.at;
		while (this.at < text.length && !DELIMITER.has(text.charCodeAt(this.at))) {
			this.at++;
		}
		if (this.at === start) {
			this.fail(`Unexpected "${text[this.at] ?? 'end of file'}"`);
		}
		return text.slice(start, this.at);
	}

	value(path) {
		if (++this.depth > MAX_DEPTH) {
			this.fail('Nested too deeply');
		}
		try {
			return this.read(path);
		} finally {
			this.depth--;
		}
	}

	read(path) {
		this.skip();
		const code = this.text.charCodeAt(this.at);
		if (code === 0x7b) {
			this.at++;
			const object = {};
			for (;;) {
				this.skip();
				if (this.text.charCodeAt(this.at) === 0x7d) {
					this.at++;
					return object;
				}
				const key = this.string();
				this.skip();
				if (this.text.charCodeAt(this.at) !== 0x3d) {
					this.fail(`Expected "=" after ${key}`);
				}
				this.at++;
				const start = (this.skip(), this.at);
				object[key] = this.value(path === 1 ? 2 : key === 'objects' && path === 0 ? 1 : 3);
				if (path === 1) {
					this.spans.set(key, [start, this.at]);
				}
				this.skip();
				if (this.text.charCodeAt(this.at) !== 0x3b) {
					this.fail(`Expected ";" after ${key}`);
				}
				this.at++;
			}
		}
		if (code === 0x28) {
			this.at++;
			const list = [];
			for (;;) {
				this.skip();
				const next = this.text.charCodeAt(this.at);
				if (next === 0x29) {
					this.at++;
					return list;
				}
				list.push(this.value(3));
				this.skip();
				if (this.text.charCodeAt(this.at) === 0x2c) {
					this.at++;
				} else if (this.text.charCodeAt(this.at) !== 0x29) {
					this.fail('Expected "," or ")"');
				}
			}
		}
		return this.string();
	}
}

/** `{ value, spans }`: the document, and `spans` of each object id under `objects` as [start, end) offsets of its value. */
function parse(text) {
	const marker = CONFLICT.exec(text);
	if (marker) {
		const line = text.slice(0, marker.index).split('\n').length;
		throw new PlistError('The file has a merge conflict', line);
	}
	const reader = new Reader(text);
	const value = reader.value(0);
	reader.skip();
	if (reader.at !== text.length) {
		reader.fail('Text after the end of the document');
	}
	return { value, spans: reader.spans };
}

module.exports = { parse, quote, PlistError };
