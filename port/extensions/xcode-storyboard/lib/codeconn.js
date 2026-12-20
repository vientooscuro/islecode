'use strict';
// Connections between a document and code: where a class is declared in Swift or Objective-C text, the lines that add an
// outlet or an action to it, whether a property still exists, and the connection element that goes in the document.
// Text scanning only (comments and strings are skipped when matching braces); the extension finds the files.
const xml = require('./xml');
const { newId } = require('./format');
const { uikitName } = require('./schema');
const { need } = require('./edit');

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CLASS_NAME = /^[A-Za-z_][A-Za-z0-9_.]{0,127}$/;
const EVENTS = { button: 'touchUpInside', switch: 'valueChanged', slider: 'valueChanged', segmentedControl: 'valueChanged', textField: 'editingChanged', pageControl: 'valueChanged', stepper: 'valueChanged', datePicker: 'valueChanged' };

/** A copy of `text` with comments and string contents blanked (same length), so braces and names can be matched safely. */
function blank(text) {
	const out = text.split('');
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		const next = text[i + 1];
		if (c === '/' && next === '/') {
			for (; i < text.length && text[i] !== '\n'; i++) {
				out[i] = ' ';
			}
		} else if (c === '/' && next === '*') {
			const end = text.indexOf('*/', i + 2);
			const stop = end === -1 ? text.length : end + 2;
			for (; i < stop; i++) {
				if (text[i] !== '\n') {
					out[i] = ' ';
				}
			}
		} else if (c === '"') {
			i++;
			while (i < text.length && text[i] !== '"' && text[i] !== '\n') {
				if (text[i] === '\\') {
					out[i] = ' ';
					i++;
				}
				out[i] = ' ';
				i++;
			}
			i++;
		} else {
			i++;
		}
	}
	return out.join('');
}

/** The matching close brace of the open brace at `open` in blanked text, or -1. */
function closeOf(clean, open) {
	let depth = 0;
	for (let i = open; i < clean.length; i++) {
		if (clean[i] === '{') {
			depth++;
		} else if (clean[i] === '}' && --depth === 0) {
			return i;
		}
	}
	return -1;
}

/** Finds `class Name` in Swift text: { open, close, bodyStart } offsets of the braces, or undefined. */
function findSwiftClass(text, name) {
	if (!CLASS_NAME.test(name)) {
		return undefined;
	}
	const clean = blank(text);
	const short = name.split('.').pop();
	const match = new RegExp(`\\b(?:final\\s+)?class\\s+${short}\\b[^{;]*\\{`).exec(clean);
	if (!match) {
		return undefined;
	}
	const open = match.index + match[0].length - 1;
	const close = closeOf(clean, open);
	return close === -1 ? undefined : { open, close, clean };
}

const lineStart = (text, offset) => text.lastIndexOf('\n', offset - 1) + 1;
const lineEnd = (text, offset) => {
	const at = text.indexOf('\n', offset);
	return at === -1 ? text.length : at;
};
const indentOfLine = (text, offset) => /^[ \t]*/.exec(text.slice(lineStart(text, offset), offset + 200))[0];

/** The end of the last member line matching `pattern` inside the class body, or the line of the opening brace. */
function anchor(text, cls, pattern) {
	const body = cls.clean.slice(cls.open, cls.close);
	let last;
	for (const found of body.matchAll(pattern)) {
		last = found;
	}
	if (last) {
		let end = cls.open + last.index + last[0].length;
		// A member with a body (an action) ends at its closing brace.
		if (/\{\s*$/.test(last[0])) {
			end = closeOf(cls.clean, cls.open + last.index + last[0].lastIndexOf('{')) + 1;
		}
		return { at: lineEnd(text, end), indent: indentOfLine(text, cls.open + last.index) };
	}
	return { at: lineEnd(text, cls.open), indent: `${indentOfLine(text, cls.open)}    ` };
}

function swiftOutline(text, className, kind, spec) {
	const cls = findSwiftClass(text, className);
	if (!cls) {
		return undefined;
	}
	const pattern = kind === 'outlet' ? /^[ \t]*@IBOutlet\b[^\n]*$/gm : /^[ \t]*@IBAction\b[^\n{]*\{[ \t]*$/gm;
	const place = anchor(text, cls, pattern) ?? anchor(text, cls, /^[ \t]*@IBOutlet\b[^\n]*$/gm);
	const { at, indent } = place.at === lineEnd(text, cls.open) && kind === 'action' ? anchor(text, cls, /^[ \t]*@IBOutlet\b[^\n]*$/gm) : place;
	const lines = kind === 'outlet'
		? [`@IBOutlet ${spec.collection ? 'var' : `${spec.storage ?? 'weak'} var`} ${spec.name}: ${spec.collection ? `[${spec.type}]!` : `${spec.type}!`}`]
		: [`@IBAction func ${spec.name}(_ sender: ${spec.sender ?? 'Any'}) {`, '}'];
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const blankBefore = kind === 'action' ? eol : '';
	return { start: at, end: at, text: `${blankBefore}${eol}${lines.map(line => indent + line).join(eol)}` };
}

/** Finds `@interface Name` (or a `()` extension) and `@implementation Name` in Objective-C text. */
function objcRanges(text, name) {
	const clean = blank(text);
	const short = name.split('.').pop();
	const out = { interfaces: [], implementation: undefined };
	for (const m of clean.matchAll(new RegExp(`@interface\\s+${short}\\b[^\\n]*`, 'g'))) {
		const end = clean.indexOf('@end', m.index);
		if (end !== -1) {
			out.interfaces.push({ start: m.index, headEnd: m.index + m[0].length, end, extension: /@interface\s+\w+\s*\(\s*\)/.test(m[0]), brace: /\{\s*$/.test(m[0]) });
		}
	}
	const impl = new RegExp(`@implementation\\s+${short}\\b`).exec(clean);
	if (impl) {
		const end = clean.indexOf('@end', impl.index);
		if (end !== -1) {
			out.implementation = { start: impl.index, end };
		}
	}
	return out;
}

/** The edits for an Objective-C class: [{ part: 'h' | 'm', ... }] by the files given ({ h, m } texts). */
function objcEdits(files, className, kind, spec) {
	const eol = '\n';
	const edits = [];
	const sources = { h: files.h, m: files.m };
	const ranges = Object.fromEntries(Object.entries(sources).filter(([, text]) => text !== undefined).map(([part, text]) => [part, objcRanges(text, className)]));
	const extensionIn = Object.keys(ranges).find(part => ranges[part].interfaces.some(i => i.extension));
	const publicIn = Object.keys(ranges).find(part => ranges[part].interfaces.some(i => !i.extension));
	if (kind === 'outlet') {
		const part = extensionIn ?? publicIn;
		const iface = part && ranges[part].interfaces.find(i => (extensionIn ? i.extension : !i.extension));
		if (!iface) {
			return undefined;
		}
		const text = sources[part];
		const at = lineEnd(text, iface.headEnd);
		const star = spec.collection ? 'NSArray<' + spec.type + ' *> *' : `${spec.type} *`;
		edits.push({ part, start: at, end: at, text: `${eol}@property (nonatomic, ${spec.collection ? 'strong' : spec.storage ?? 'weak'}) IBOutlet ${star}${spec.name};` });
		return edits;
	}
	const declare = publicIn ?? extensionIn;
	const iface = declare && ranges[declare].interfaces.find(i => (publicIn ? !i.extension : i.extension));
	if (iface) {
		const text = sources[declare];
		const at = lineEnd(text, iface.headEnd);
		edits.push({ part: declare, start: at, end: at, text: `${eol}- (IBAction)${spec.name}:(id)sender;` });
	}
	const implPart = Object.keys(ranges).find(part => ranges[part].implementation);
	if (implPart) {
		const impl = ranges[implPart].implementation;
		const at = lineStart(sources[implPart], impl.end);
		edits.push({ part: implPart, start: at, end: at, text: `- (IBAction)${spec.name}:(id)sender {${eol}}${eol}${eol}` });
	}
	return edits.length ? edits : undefined;
}

/** Does the class declare `name` as a property, outlet or var (Swift or Objective-C text)? */
function hasMember(text, className, name) {
	if (!IDENT.test(name)) {
		return false;
	}
	const clean = blank(text);
	const swift = findSwiftClass(text, className);
	if (swift) {
		return new RegExp(`\\b(?:var|let)\\s+${name}\\b`).test(clean.slice(swift.open, swift.close));
	}
	return new RegExp(`\\b${name}\\s*;`).test(clean) && new RegExp(`@interface\\s+${className.split('.').pop()}\\b`).test(clean);
}

/** Does text declare the class at all (Swift class or Objective-C interface/implementation)? */
function declaresClass(text, className) {
	if (!CLASS_NAME.test(className)) {
		return false;
	}
	const clean = blank(text);
	const short = className.split('.').pop();
	return new RegExp(`\\bclass\\s+${short}\\b`).test(clean) || new RegExp(`@(?:interface|implementation)\\s+${short}\\b`).test(clean);
}

/** Does a Swift or Objective-C text have an action with this selector? */
function hasAction(text, selector) {
	const clean = blank(text);
	const base = selector.replace(/:$/, '');
	return new RegExp(`\\bfunc\\s+${base}\\s*\\(`).test(clean) || new RegExp(`\\(IBAction\\)\\s*${base}\\b`).test(clean);
}

/** The element a connection adds to the document, and the owner it belongs under. */
function connectionElement(doc, kind, { source, controller, name, event, collection }) {
	const used = new Set(doc.ids);
	const owner = need(doc.objects.get(kind === 'outlet' ? controller : source), 'The object is gone.');
	const dest = need(doc.objects.get(kind === 'outlet' ? source : controller), 'The object is gone.');
	const id = newId(used);
	if (kind === 'outlet') {
		return { owner, spec: { name: collection ? 'outletCollection' : 'outlet', attrs: [['property', name], ['destination', dest.id], ...(collection ? [['collectionClass', 'NSMutableArray']] : []), ['id', id]] } };
	}
	return { owner, spec: { name: 'action', attrs: [['selector', `${name}:`], ['destination', dest.id], ['eventType', event ?? EVENTS[owner.tag] ?? 'touchUpInside'], ['id', id]] } };
}

function addConnectionEdits(doc, owner, spec) {
	const holder = xml.child(owner.el, 'connections');
	if (holder) {
		return xml.insertChild(doc.xml, holder, spec);
	}
	const kids = xml.elements(owner.el);
	const index = kids.findIndex(kid => kid.name === 'variation');
	return xml.insertChild(doc.xml, owner.el, { name: 'connections', kids: [spec] }, index === -1 ? undefined : index);
}

/** A new segue from a view or controller to a controller. */
function addSegue(doc, { from, to, kind, identifier }) {
	const source = need(doc.objects.get(from), 'The object is gone.');
	const target = need(doc.objects.get(to), 'The object is gone.');
	if (target.kind !== 'controller') {
		throw new Error('A segue goes to a view controller.');
	}
	if (!['show', 'showDetail', 'presentation', 'popover'].includes(kind)) {
		throw new Error('Unknown segue kind.');
	}
	if (identifier !== undefined && !/^[\w .-]{1,80}$/.test(identifier)) {
		throw new Error('The identifier may hold letters, digits, spaces, dots, dashes and underscores.');
	}
	const used = new Set(doc.ids);
	const spec = { name: 'segue', attrs: [['destination', target.id], ['kind', kind], ...(identifier ? [['identifier', identifier]] : []), ['id', newId(used)]] };
	return addConnectionEdits(doc, source, spec);
}

/** What a launch screen may not hold: custom classes, outlets, actions and segues are not run before the app starts. */
function launchScreenIssues(doc) {
	const issues = [];
	for (const entry of doc.objects.values()) {
		if (xml.attr(entry.el, 'customClass') !== undefined && entry.kind !== 'placeholder') {
			issues.push({ id: entry.id, message: 'A launch screen cannot use a custom class.' });
		}
	}
	for (const connection of doc.connections.values()) {
		if (['outlet', 'outletCollection', 'action', 'segue'].includes(connection.kind)) {
			issues.push({ id: connection.id, message: `A launch screen cannot have ${connection.kind === 'segue' ? 'a segue' : `an ${connection.kind}`}.` });
		}
	}
	return issues;
}

const outletType = entry => xml.attr(entry.el, 'customClass') ?? uikitName(entry.tag);

module.exports = { findSwiftClass, swiftOutline, objcEdits, hasMember, hasAction, declaresClass, connectionElement, addConnectionEdits, addSegue, launchScreenIssues, outletType, IDENT, CLASS_NAME, EVENTS, blank };
