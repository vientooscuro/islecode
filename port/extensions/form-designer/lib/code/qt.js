'use strict';
// A Qt form's class reaches the widgets through `ui`, so the code needs no declarations; a handler is a slot that
// QMetaObject::connectSlotsByName connects by its name, `on_okButton_clicked`.
const { stem } = require('./index');
const { classBody, methodBody, bodyOffset, atEndOf, classBases, unitOf } = require('./clike');
const { mask, renameIn, eolOf, lineEnd, indentAt, closing } = require('../util');

const isHeader = file => /\.(?:h|hpp|hh)$/i.test(file.path);

/** The class that owns the form: the one of its name, else the class whose file mentions `Ui::<Name>`. */
function owner(files, form) {
	for (const file of files.filter(isHeader)) {
		const masked = mask(file.text);
		const uses = new RegExp(`\\bUi(?:::|_|\\s*\\{[^}]*\\bclass\\s+)${form.className}\\b`).test(masked);
		for (const found of masked.matchAll(/\bclass\s+(?:[A-Z_][A-Z0-9_]*\s+)?(\w+)[^;{}]*\{/g)) {
			if (found[1] !== form.className && !uses) continue;
			const open = found.index + found[0].length - 1;
			return { ...file, masked, name: found[1], body: { at: found.index, open, close: closing(masked, open) } };
		}
	}
	return undefined;
}
const sources = files => files.filter(file => !isHeader(file));

module.exports = {
	candidates: path => ['h', 'hpp', 'cpp', 'cc', 'cxx'].map(ext => `${stem(path)}.${ext}`),
	missing: 'The class that uses this form was not found. Put it beside the form, with the same file name.',
	add: () => [], remove: () => [],
	rename(files, form, from, to) {
		const slots = new RegExp(`\\bon_${from}_(\\w+)\\b`, 'g');
		return files.flatMap(file => [
			...renameIn(file.text, from, to, { through: ['ui', 'm_ui', 'ui_'], bare: false }),
			...[...mask(file.text).matchAll(slots)].map(found => ({ start: found.index, end: found.index + found[0].length, text: `on_${to}_${found[1]}` })),
		].map(edit => ({ path: file.path, ...edit })));
	},
	handler(files, form, node, { name, params = '' }) {
		const unit = owner(files, form);
		const code = unit && (sources(files).find(file => stem(file.path) === stem(unit.path)) ?? sources(files)[0]);
		if (!code) return [];
		const edits = [], eol = eolOf(unit.text);
		if (!new RegExp(`\\b${name}\\s*\\(`).test(unit.masked.slice(unit.body.open, unit.body.close))) {
			const outer = indentAt(unit.text, unit.body.at), indent = outer + unitOf(unit.text, unit.body);
			const slots = /\bprivate\s+(?:slots|Q_SLOTS)\s*:/.exec(unit.masked.slice(unit.body.open, unit.body.close));
			if (slots) { const at = lineEnd(unit.text, unit.body.open + slots.index); edits.push({ path: unit.path, start: at, end: at, text: `${indent}void ${name}(${params});${eol}` }); }
			else edits.push({ path: unit.path, ...atEndOf(unit.text, unit.body, ['', `${outer}private slots:`, `${indent}void ${name}(${params});`]) });
		}
		if (!this.locate(files, form, name)) edits.push({ path: code.path, start: code.text.length, end: code.text.length, text: [code.text.endsWith('\n') || !code.text ? '' : eol, `void ${unit.name}::${name}(${params})`, '{', '    ', '}', ''].join(eol) });
		return edits;
	},
	locate(files, form, name) {
		for (const file of sources(files)) {
			const masked = mask(file.text);
			const found = new RegExp(`::\\s*${name}\\s*\\(`).exec(masked);
			const method = found && methodBody(masked, name, found.index);
			if (method) return { path: file.path, offset: bodyOffset(file.text, method) };
		}
		return undefined;
	},
	bases: files => classBases(files, /\bclass\s+(?:[A-Z_][A-Z0-9_]*\s+)?(\w+)\s*(?:final\s*)?:\s*public\s+([\w:]+)/g),
};
