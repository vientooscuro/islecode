'use strict';
// The Java class of a form: a JavaFX controller with `@FXML` fields and methods, or the class an IntelliJ form binds to.
const { classBody, methodBody, bodyOffset, atEndOf, unitOf, afterLine, wholeLine, classBases } = require('./clike');
const { mask, renameIn, eolOf, indentAt, lineEnd } = require('../util');

function owner(files, form) {
	for (const file of files) {
		const masked = mask(file.text);
		const body = form.codeClass && classBody(masked, form.codeClass);
		if (body) return { ...file, masked, body };
	}
	return undefined;
}
const simple = cls => cls.split('.').at(-1);

/** The top level of the class body, with the bodies of its members blanked. */
function level(unit) {
	let depth = 0, out = '';
	for (let i = unit.body.open + 1; i < unit.body.close; i++) {
		const char = unit.masked[i];
		if (char === '}') depth--;
		out += depth === 0 || char === '\n' ? char : ' ';
		if (char === '{') depth++;
	}
	return { text: out, from: unit.body.open + 1 };
}
const FIELD = /(?:@FXML\s+)?(?:\b(?:private|protected|public|final|static)\s+)*\b[\w.]+(?:<[^;=()]*>)?\s+(\w+)\s*;/g;
const fieldsOf = unit => { const { text, from } = level(unit); return [...text.matchAll(FIELD)].filter(found => !/^\s*(?:return|package|import)\b/.test(found[0])).map(found => ({ name: found[1], start: from + found.index, end: from + found.index + found[0].length })); };

function imports(unit, classes) {
	const eol = eolOf(unit.text);
	const lines = [...unit.masked.matchAll(/^[ \t]*import\s+(?:static\s+)?([\w.*]+)\s*;/gm)];
	const known = new Set(lines.map(line => line[1]));
	const wanted = [...new Set(classes)].filter(name => name.includes('.') && !name.startsWith('java.lang.') && !known.has(name) && !known.has(`${name.slice(0, name.lastIndexOf('.'))}.*`));
	if (!wanted.length) return [];
	const text = wanted.map(name => `import ${name};${eol}`).join('');
	const pack = /^[ \t]*package\s+[\w.]+\s*;/m.exec(unit.masked);
	const at = lines.at(-1) ?? pack;
	return [{ path: unit.path, ...(at ? afterLine(unit.text, at.index + at[0].length, (lines.length ? '' : eol) + text) : { start: 0, end: 0, text: text + eol }) }];
}

const generic = { TableView: '<?>', TreeView: '<?>', ListView: '<?>', ComboBox: '<?>', ChoiceBox: '<?>', TableColumn: '<?, ?>', TreeTableView: '<?>', Spinner: '<?>' };

function language({ fx }) {
	return {
		candidates: (path, form) => form?.codeClass ? [{ java: form.codeClass }] : [],
		missing: fx ? 'Set the controller class of the form and create it, then its fields and handlers are written too.' : 'The class this form is bound to was not found, so only the form file changed.',
		add(files, form, node) {
			const unit = owner(files, form);
			if (!unit || !node.name || fieldsOf(unit).some(field => field.name === node.name)) return [];
			const eol = eolOf(unit.text), indent = indentAt(unit.text, unit.body.at) + unitOf(unit.text, unit.body);
			const cls = form.fullClass(node.cls);
			const last = fieldsOf(unit).at(-1);
			const line = fx ? [`${indent}@FXML`, `${indent}private ${simple(cls)}${generic[simple(cls)] ?? ''} ${node.name};`] : [`${indent}private ${simple(cls)} ${node.name};`];
			const at = last ? afterLine(unit.text, last.end, line.join(eol) + eol) : afterLine(unit.text, unit.body.open, line.join(eol) + eol);
			return [...imports(unit, fx ? ['javafx.fxml.FXML', cls] : [cls]), { path: unit.path, ...at }];
		},
		remove(files, form, nodes) {
			const unit = owner(files, form);
			if (!unit) return [];
			const names = new Set(nodes.map(node => node.name).filter(Boolean));
			return fieldsOf(unit).filter(field => names.has(field.name)).map(field => ({ path: unit.path, ...wholeLine(unit.text, field.start + /^\s*/.exec(unit.text.slice(field.start))[0].length, field.end) }));
		},
		rename(files, form, from, to) {
			const unit = owner(files, form);
			return unit ? renameIn(unit.text, from, to).filter(edit => edit.start > unit.body.open && edit.end < unit.body.close).map(edit => ({ path: unit.path, ...edit })) : [];
		},
		handler(files, form, node, { name, params = 'java.awt.event.ActionEvent', listener }) {
			const unit = owner(files, form);
			if (!unit || this.locate(files, form, name)) return [];
			const step = unitOf(unit.text, unit.body), indent = indentAt(unit.text, unit.body.at) + step, eol = eolOf(unit.text);
			const method = ['', ...(fx ? [`${indent}@FXML`] : []), `${indent}private void ${name}(${simple(params)} event) {`, `${indent}${step}`, `${indent}}`];
			const edits = [...imports(unit, fx ? ['javafx.fxml.FXML', params] : [params])];
			if (!fx && node.name && listener) {
				const line = `${node.name}.${listener}(this::${name});`;
				const short = simple(form.codeClass);
				const start = methodBody(unit.masked, short, unit.body.open, unit.body.close);
				if (start) { const at = unit.text.slice(start.open + 1, start.close).trim() ? lineEnd(unit.text, lastCode(unit.masked, start)) : start.open + 1; edits.push({ path: unit.path, start: at, end: at, text: at === start.open + 1 ? `${eol}${indent}${step}${line}${eol}${indent}` : `${indent}${step}${line}${eol}` }); }
				else method.unshift('', `${indent}public ${short}() {`, `${indent}${step}${line}`, `${indent}}`);
			}
			edits.push({ path: unit.path, ...atEndOf(unit.text, unit.body, method) });
			return edits;
		},
		locate(files, form, name) {
			const unit = owner(files, form);
			const method = unit && methodBody(unit.masked, name, unit.body.open, unit.body.close);
			return method && { path: unit.path, offset: bodyOffset(unit.text, method) };
		},
		bases: files => classBases(files, /\bclass\s+(\w+)(?:<[^{]*?>)?\s+extends\s+([\w.]+)/g),
	};
}
const lastCode = (masked, method) => { let at = method.close - 1; while (at > method.open && /\s/.test(masked[at])) at--; return at; };

module.exports = { fxml: language({ fx: true }), swing: language({ fx: false }) };
