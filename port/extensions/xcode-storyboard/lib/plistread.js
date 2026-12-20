'use strict';
// Reads the XML property list `ibtool` prints (dict, array, string, integer, real, true, false) into plain values.
const xml = require('./xml');

function value(doc, el, depth = 0) {
	if (depth > 32) {
		throw new Error('The property list is nested too deeply.');
	}
	const kids = xml.elements(el);
	switch (el.name) {
		case 'dict': {
			const out = {};
			for (let i = 0; i + 1 < kids.length; i += 2) {
				out[xml.textOf(doc, kids[i])] = value(doc, kids[i + 1], depth + 1);
			}
			return out;
		}
		case 'array':
			return kids.map(kid => value(doc, kid, depth + 1));
		case 'string':
			return xml.textOf(doc, el);
		case 'integer':
		case 'real':
			return Number(xml.textOf(doc, el));
		case 'true':
			return true;
		case 'false':
			return false;
		default:
			return undefined;
	}
}

function parsePlist(text) {
	const parsed = xml.parse(text);
	const root = xml.elements(parsed.root)[0];
	return root ? value(parsed, root) : undefined;
}

module.exports = { parsePlist };
