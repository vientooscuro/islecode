'use strict';
// Property lists as typed values both sides can send: { t, v } where t is one of TYPES. A dictionary keeps its pairs
// in order as [key, value] (no object, so a key such as "__proto__" stays a key). Integers keep their decimal text,
// so a 64-bit value survives. `parseXml` reads what `plutil -convert xml1` prints; `toXml` writes the value form
// `defaults write` takes, which keeps every type exactly (no -int/-float/-date flag parsing).
// The conversions to and from JSON and the previews are in webview/core.js, which the page runs too.
// Pure and synchronous; nothing here runs a tool or touches a file.

const core = require('../webview/core');

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
function unescapeXml(text) {
	return text.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, name) => {
		if (name[0] !== '#') return ENTITIES[name];
		const code = name[1] === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
		return String.fromCodePoint(code);
	});
}
const escapeXml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Reads an XML property list (plutil -convert xml1). Throws an Error naming what it did not expect. */
function parseXml(text) {
	let at = 0;
	const fail = what => {
		throw new Error(`Unexpected ${what} at offset ${at} of the property list`);
	};
	// The next tag, skipping text between tags, the XML declaration, the doctype and comments.
	const nextTag = () => {
		const skip = (open, end) => {
			const close = text.indexOf(end, open);
			if (close === -1) fail('end');
			at = close + end.length;
		};
		for (;;) {
			const open = text.indexOf('<', at);
			if (open === -1) return undefined;
			if (text.startsWith('<?', open)) {
				skip(open, '?>');
			} else if (text.startsWith('<!--', open)) {
				skip(open, '-->');
			} else if (text.startsWith('<!', open)) {
				skip(open, '>');
			} else {
				const close = text.indexOf('>', open);
				if (close === -1) fail('end');
				at = close + 1;
				const body = text.slice(open + 1, close).trim();
				const closing = body.startsWith('/');
				const empty = body.endsWith('/');
				const name = body.replace(/^\//, '').replace(/\/$/, '').split(/\s/)[0];
				return { name, closing, empty };
			}
		}
	};
	// The text up to </name>.
	const content = name => {
		const end = text.indexOf(`</${name}>`, at);
		if (end === -1) fail(`end of <${name}>`);
		const raw = text.slice(at, end);
		at = end + name.length + 3;
		return unescapeXml(raw);
	};
	const value = tag => {
		if (!tag || tag.closing) fail(tag ? `</${tag.name}>` : 'end');
		switch (tag.name) {
			case 'string':
				return { t: 'string', v: tag.empty ? '' : content('string') };
			case 'integer': {
				const raw = tag.empty ? '' : content('integer').trim();
				if (!/^[-+]?\d+$/.test(raw)) fail(`integer "${raw}"`);
				return { t: 'integer', v: BigInt(raw).toString() };
			}
			case 'real': {
				const raw = tag.empty ? '' : content('real').trim();
				const number = /^[-+]?inf(inity)?$/i.test(raw) ? (raw.startsWith('-') ? -Infinity : Infinity) : /^nan$/i.test(raw) ? NaN : Number(raw);
				if (raw === '' || (Number.isNaN(number) && !/^nan$/i.test(raw))) fail(`real "${raw}"`);
				return { t: 'real', v: number };
			}
			case 'true':
			case 'false':
				if (!tag.empty && nextTag()?.name !== tag.name) fail(`<${tag.name}>`);
				return { t: 'bool', v: tag.name === 'true' };
			case 'date':
				return { t: 'date', v: tag.empty ? '' : content('date').trim() };
			case 'data':
				return { t: 'data', v: tag.empty ? '' : content('data').replace(/\s+/g, '') };
			case 'array': {
				const items = [];
				if (tag.empty) return { t: 'array', v: items };
				for (let item = nextTag(); !(item?.closing && item.name === 'array'); item = nextTag()) items.push(value(item));
				return { t: 'array', v: items };
			}
			case 'dict': {
				const pairs = [];
				if (tag.empty) return { t: 'dict', v: pairs };
				for (let key = nextTag(); !(key?.closing && key.name === 'dict'); key = nextTag()) {
					if (key?.name !== 'key') fail(key ? `<${key.name}> where a <key> belongs` : 'end');
					const name = key.empty ? '' : content('key');
					pairs.push([name, value(nextTag())]);
				}
				return { t: 'dict', v: pairs };
			}
			default:
				return fail(`<${tag.name}>`);
		}
	};
	let tag = nextTag();
	if (tag?.name === 'plist') {
		if (tag.empty) return { t: 'dict', v: [] };
		tag = nextTag();
	}
	return value(tag);
}

/** The element `defaults write <domain> <key> <value>` takes for this value: the type is exact, the text escaped. */
function toXml(value) {
	switch (value.t) {
		case 'string':
			return `<string>${escapeXml(value.v)}</string>`;
		case 'integer':
			return `<integer>${value.v}</integer>`;
		case 'real':
			return `<real>${Number.isFinite(value.v) ? String(value.v) : Number.isNaN(value.v) ? 'nan' : value.v > 0 ? '+infinity' : '-infinity'}</real>`;
		case 'bool':
			return value.v ? '<true/>' : '<false/>';
		case 'date':
			return `<date>${value.v}</date>`;
		case 'data':
			return `<data>${value.v}</data>`;
		case 'array':
			return `<array>${value.v.map(toXml).join('')}</array>`;
		case 'dict':
			return `<dict>${value.v.map(([key, item]) => `<key>${escapeXml(key)}</key>${toXml(item)}`).join('')}</dict>`;
	}
	throw new Error(`Unknown type ${value?.t}`);
}

module.exports = { ...core, parseXml, toXml };
