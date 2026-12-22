'use strict';
// Windows Forms and Avalonia: the designer file, or Avalonia's name generator, declares the components, so the class's own
// .cs file only has the handlers and the uses of the names.
const { classBody, methodBody, bodyOffset, atEndOf, unitOf, classBases } = require('./clike');
const { mask, renameIn, eolOf, indentAt } = require('../util');

function owner(files, form) {
	for (const file of files) {
		const masked = mask(file.text);
		const body = classBody(masked, form.className);
		if (body) return { ...file, masked, body };
	}
	return undefined;
}

/** A type by its short name when the file has a `using` of its namespace. */
function typeName(unit, full) {
	const at = full.lastIndexOf('.');
	return at !== -1 && new RegExp(`^\\s*(?:global\\s+)?using\\s+${full.slice(0, at).replaceAll('.', '\\.')}\\s*;`, 'm').test(unit.masked) ? full.slice(at + 1) : full;
}

const language = (candidates, missing, qualify) => ({
	candidates,
	missing,
	add: () => [], remove: () => [],
	rename(files, form, from, to) {
		const unit = owner(files, form);
		return unit ? renameIn(unit.text, from, to).filter(edit => edit.start > unit.body.open && edit.end < unit.body.close).map(edit => ({ path: unit.path, ...edit })) : [];
	},
	handler(files, form, node, { name, params = 'EventArgs' }) {
		const unit = owner(files, form);
		if (!unit || methodBody(unit.masked, name, unit.body.open, unit.body.close)) return [];
		const indent = indentAt(unit.text, unit.body.at) + unitOf(unit.text, unit.body);
		const sender = /\?\s+\w+\s*[,)]/.test(unit.masked) || /#nullable enable/.test(unit.text) ? 'object?' : 'object';
		const type = typeName(unit, qualify(params));
		return [{ path: unit.path, ...atEndOf(unit.text, unit.body, ['', `${indent}private void ${name}(${sender} sender, ${type} e)`, `${indent}{`, `${indent}${unitOf(unit.text, unit.body)}`, `${indent}}`]) }];
	},
	locate(files, form, name) {
		const unit = owner(files, form);
		const method = unit && methodBody(unit.masked, name, unit.body.open, unit.body.close);
		return method && { path: unit.path, offset: bodyOffset(unit.text, method) };
	},
	bases: files => classBases(files, /\bclass\s+(\w+)(?:<[^{]*?>)?\s*:\s*([\w.]+)/g),
	eolOf,
});

module.exports = {
	winforms: language(path => [path.replace(/\.designer\.cs$/i, '.cs')], 'The code file of this form was not found, so only the designer file changed.', params => params.includes('.') ? params : params === 'EventArgs' ? 'System.EventArgs' : `System.Windows.Forms.${params}`),
	avalonia: language(path => [`${path}.cs`], 'The code file of this view was not found. A handler needs the .axaml.cs file beside the view.', params => params),
};
