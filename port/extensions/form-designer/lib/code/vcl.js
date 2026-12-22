'use strict';
// C++Builder's unit: the class in the header keeps a `__published:` part that the IDE writes, one line per component and
// handler, and the source file has the bodies.
const { stem } = require('./index');
const { classBody, methodBody, bodyOffset, afterLine, wholeLine, classBases } = require('./clike');
const { mask, lineStart, indentAt, renameIn, eolOf } = require('../util');

const isHeader = file => /\.(?:h|hpp|hh)$/i.test(file.path);

function header(files, form) {
	for (const file of files.filter(isHeader)) {
		const masked = mask(file.text);
		const body = classBody(masked, form.className);
		if (body) return { ...file, masked, body };
	}
	return undefined;
}
const source = (files, unit) => files.find(file => /\.(?:cpp|cc|cxx)$/i.test(file.path) && (!unit || stem(file.path) === stem(unit.path))) ?? files.find(file => /\.(?:cpp|cc|cxx)$/i.test(file.path));

/** The published part: from the label (or the bracket) to the next access label. */
function published(unit) {
	const inside = unit.masked.slice(unit.body.open + 1, unit.body.close);
	const label = /__published\s*:/.exec(inside);
	const from = unit.body.open + 1 + (label ? label.index + label[0].length : 0);
	const next = /\b(?:private|protected|public|__published)\s*:/.exec(unit.masked.slice(from, unit.body.close));
	return { from, to: next ? from + next.index : unit.body.close, labelled: Boolean(label) };
}
const FIELD = /^[ \t]*[\w:]+(?:<[^;\n]*>)?\s*\*\s*(\w+)\s*;/gm;
const METHOD = /^[ \t]*[\w:]+[\w:\s*&]*?(\w+)\s*\([^;{]*\)\s*;/gm;
const all = (pattern, unit, part) => [...unit.masked.slice(part.from, part.to).matchAll(pattern)].map(found => ({ name: found[1], start: part.from + found.index, end: part.from + found.index + found[0].length }));

function insertAt(unit, part, after, line) {
	const { text } = unit;
	const eol = eolOf(text);
	const like = after ?? all(FIELD, unit, part)[0] ?? all(METHOD, unit, part)[0];
	const indent = like ? indentAt(text, like.start + /^\s*/.exec(text.slice(like.start))[0].length) : `${indentAt(text, unit.body.at)}\t`;
	if (after) return { path: unit.path, ...afterLine(text, after.end, `${indent}${line}${eol}`) };
	const label = part.labelled ? '' : `${indentAt(text, unit.body.at)}__published:\t// IDE-managed Components${eol}`;
	return { path: unit.path, ...afterLine(text, part.from, `${label}${indent}${line}${eol}`) };
}

function include(unit, name) {
	if (!name || new RegExp(`#\\s*include\\s*[<"](?:Vcl\\.|FMX\\.)?${name.replace(/^(?:Vcl|FMX)\./, '').replaceAll('.', '\\.')}\\.h(?:pp)?[>"]`, 'i').test(unit.text)) return [];
	const last = [...unit.masked.matchAll(/^[ \t]*#\s*include\b.*$/gm)].filter(found => found.index < unit.body.at).at(-1);
	return last ? [{ path: unit.path, ...afterLine(unit.text, last.index, `#include <${name}.hpp>${eolOf(unit.text)}`) }] : [];
}

module.exports = {
	candidates: path => ['h', 'hpp', 'cpp'].map(ext => `${stem(path)}.${ext}`),
	missing: 'The C++ header of this form was not found, so only the form file changed.',
	add(files, form, node) {
		const unit = header(files, form);
		if (!unit) return [];
		const part = published(unit);
		return [...include(unit, form.catalog.classes[node.cls]?.header), insertAt(unit, part, all(FIELD, unit, part).at(-1), `${node.cls} *${node.name};`)];
	},
	remove(files, form, nodes) {
		const unit = header(files, form);
		if (!unit) return [];
		const names = new Set(nodes.map(node => node.name));
		return all(FIELD, unit, published(unit)).filter(field => names.has(field.name)).map(field => ({ path: unit.path, ...wholeLine(unit.text, field.end, field.end) }));
	},
	rename(files, form, from, to) {
		const unit = header(files, form);
		if (!unit) return [];
		return [unit, source(files, unit)].filter(Boolean).flatMap(file => renameIn(file.text, from, to, { through: ['this', form.root.name] }).map(edit => ({ path: file.path, ...edit })));
	},
	handler(files, form, node, { name, params = 'TObject *Sender' }) {
		const unit = header(files, form);
		const code = unit && source(files, unit);
		if (!code) return [];
		const edits = [], eol = eolOf(code.text);
		const part = published(unit);
		const methods = all(METHOD, unit, part);
		if (!methods.some(method => method.name === name)) edits.push(insertAt(unit, part, methods.at(-1) ?? all(FIELD, unit, part).at(-1), `void __fastcall ${name}(${params});`));
		if (!this.locate(files, form, name)) {
			const rule = '//---------------------------------------------------------------------------';
			const tail = code.text.length === 0 || code.text.endsWith('\n') ? '' : eol;
			edits.push({ path: code.path, start: code.text.length, end: code.text.length, text: [`${tail}void __fastcall ${form.className}::${name}(${params})`, '{', '\t', '}', rule, ''].join(eol) });
		}
		return edits;
	},
	locate(files, form, name) {
		for (const file of files.filter(file => !isHeader(file))) {
			const masked = mask(file.text);
			const found = new RegExp(`\\b${form.className}\\s*::\\s*${name}\\s*\\(`).exec(masked);
			const method = found && methodBody(masked, name, found.index);
			if (method) return { path: file.path, offset: bodyOffset(file.text, method) };
		}
		return undefined;
	},
	bases: files => classBases(files, /\bclass\s+(?:PACKAGE\s+|DELPHICLASS\s+)?(\w+)\s*:\s*public\s+([\w:]+)/g),
	lineStart,
};
