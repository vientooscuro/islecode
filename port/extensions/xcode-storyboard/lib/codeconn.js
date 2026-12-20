'use strict';
// Connections between a document and code: where a class is declared in Swift or Objective-C text, the lines that add an
// outlet or an action to it, whether a property still exists, and the connection element that goes in the document.
// Text scanning only (comments and strings are skipped when matching braces); the extension finds the files.
const xml = require('./xml');
const { editableReference } = require('./model');
const { newId } = require('./format');
const { uikitName } = require('./schema');
const { responderId, systemItem } = require('./main-menu');
const { need } = require('./edit');
const { idFactory, insertSpec } = require('./scenes');
const { popoverAnchor, actionEvents, relationships, unwindContext } = require('./connection-fields');

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CLASS_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}(?:\.[A-Za-z_][A-Za-z0-9_]{0,63}){0,3}$/;
const SELECTOR = /^[A-Za-z_][A-Za-z0-9_]{0,63}(?::(?:[A-Za-z_][A-Za-z0-9_]{0,63}:){0,7})?$/;
const EVENT = /^[A-Za-z]{1,32}$/;
const WORD = /[A-Za-z_][A-Za-z0-9_]*/g;

// Names from a document are data: they are checked against these fixed patterns and compared as strings; no pattern is
// ever built from one.
const validIdent = name => typeof name === 'string' && IDENT.test(name);
const validClass = name => typeof name === 'string' && CLASS_NAME.test(name);
const validSelector = name => typeof name === 'string' && name.length <= 700 && SELECTOR.test(name);
const validUnwindAction = value => validSelector(value) && value.split(':').length === 2;
const requireValid = (ok, what) => {
	if (!ok) {
		throw new Error(`${what} is not a valid name.`);
	}
};
const shortName = name => name.split('.').pop();
/** Identifier tokens of (blanked) text with their offsets. */
const words = clean => [...clean.matchAll(WORD)].map(m => ({ w: m[0], at: m.index, end: m.index + m[0].length }));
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

/** Finds `class Name` in Swift text: { open, close, clean } offsets of the braces, or undefined. */
function findSwiftClass(text, name) {
	if (!validClass(name)) {
		return undefined;
	}
	const clean = blank(text);
	const short = shortName(name);
	const list = words(clean);
	for (let i = 0; i + 1 < list.length; i++) {
		if (list[i].w === 'class' && list[i + 1].w === short && clean[list[i].at - 1] !== '.') {
			let open = list[i + 1].end;
			while (open < clean.length && clean[open] !== '{' && clean[open] !== ';') {
				open++;
			}
			if (clean[open] !== '{') {
				continue;
			}
			const close = closeOf(clean, open);
			return close === -1 ? undefined : { open, close, clean };
		}
	}
	return undefined;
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

function checkSpec(spec) {
	requireValid(validIdent(spec.name), `The name "${String(spec.name).slice(0, 40)}"`);
	if (spec.type !== undefined) {
		requireValid(validClass(spec.type), `The type "${String(spec.type).slice(0, 40)}"`);
	}
	if (spec.sender !== undefined) {
		requireValid(validClass(spec.sender), 'The sender type');
	}
	if (spec.storage !== undefined) {
		requireValid(spec.storage === 'weak' || spec.storage === 'strong', 'The storage');
	}
}

function swiftOutline(text, className, kind, spec) {
	checkSpec(spec);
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
	const short = shortName(name);
	const list = words(clean);
	const out = { interfaces: [], implementation: undefined };
	for (let i = 0; i + 1 < list.length; i++) {
		const isAt = clean[list[i].at - 1] === '@';
		if (!isAt || list[i + 1].w !== short) {
			continue;
		}
		if (list[i].w === 'interface') {
			const end = clean.indexOf('@end', list[i].at);
			const headEnd = lineEnd(clean, list[i + 1].end);
			const rest = clean.slice(list[i + 1].end, headEnd).trim();
			if (end !== -1) {
				out.interfaces.push({ start: list[i].at - 1, headEnd, end, extension: rest.startsWith('(') && rest.slice(1).trim().startsWith(')'), brace: rest.endsWith('{') });
			}
		} else if (list[i].w === 'implementation' && !out.implementation) {
			const end = clean.indexOf('@end', list[i].at);
			if (end !== -1) {
				out.implementation = { start: list[i].at - 1, end };
			}
		}
	}
	return out;
}

/** The edits for an Objective-C class: [{ part: 'h' | 'm', ... }] by the files given ({ h, m } texts). */
function objcEdits(files, className, kind, spec) {
	checkSpec(spec);
	requireValid(validClass(className), 'The class name');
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
	if (!validIdent(name) || !validClass(className)) {
		return false;
	}
	const clean = blank(text);
	const swift = findSwiftClass(text, className);
	if (swift) {
		const list = words(clean.slice(swift.open, swift.close));
		return list.some((entry, i) => i > 0 && entry.w === name && (list[i - 1].w === 'var' || list[i - 1].w === 'let'));
	}
	const ranges = objcRanges(text, className);
	return ranges.interfaces.some(range => words(clean.slice(range.start, range.end)).some(entry => entry.w === name && clean.slice(range.start + entry.end, range.start + entry.end + 8).trimStart().startsWith(';')));
}

/** Does text declare the class at all (Swift class or Objective-C interface/implementation)? */
function declaresClass(text, className) {
	if (!validClass(className)) {
		return false;
	}
	const clean = blank(text);
	const short = shortName(className);
	const list = words(clean);
	return list.some((entry, i) => i + 1 < list.length && list[i + 1].w === short && (entry.w === 'class' || ((entry.w === 'interface' || entry.w === 'implementation') && clean[entry.at - 1] === '@')));
}

/** Does a Swift or Objective-C text have an action with this selector? */
function hasAction(text, selector) {
	if (!validSelector(selector)) {
		return false;
	}
	const base = selector.split(':')[0];
	const clean = blank(text);
	const list = words(clean);
	return list.some((entry, i) => i + 1 < list.length && list[i + 1].w === base && (entry.w === 'func' || entry.w === 'IBAction'));
}

/** The offset of a class declaration and, when given, of a member of it: plain string search, for Go to Class. */
function locate(text, className, member) {
	if (!validClass(className) || (member !== undefined && !validSelector(member) && !validIdent(member))) {
		return undefined;
	}
	const clean = blank(text);
	const short = shortName(className);
	const list = words(clean);
	const index = list.findIndex((entry, i) => i + 1 < list.length && list[i + 1].w === short && (entry.w === 'class' || entry.w === 'interface' || entry.w === 'implementation'));
	if (index === -1) {
		return undefined;
	}
	let offset = list[index].at;
	if (member) {
		const base = member.split(':')[0];
		const found = list.slice(index).find(entry => entry.w === base);
		offset = found ? found.at : offset;
	}
	return offset;
}

/** The element a connection adds to the document, and the owner it belongs under. */
function connectionElement(doc, kind, { source, controller, name, event, collection, existing }) {
	if (doc.launchScreen) throw new Error('Launch screens cannot connect to code.');
	requireValid(existing && kind === 'action' ? validSelector(name) : validIdent(name), `The name "${String(name).slice(0, 40)}"`);
	requireValid(event === undefined || (typeof event === 'string' && EVENT.test(event)), 'The event');
	const used = new Set(doc.ids);
	const owner = need(doc.objects.get(kind === 'outlet' ? controller : source), 'The object is gone.');
	const dest = need(doc.objects.get(kind === 'outlet' ? source : controller), 'The object is gone.');
	const id = newId(used);
	if (owner.reference || dest.reference) throw new Error('A storyboard reference cannot connect to code.');
	if (owner.scene !== dest.scene) throw new Error('Connections must stay in one scene.');
	if (owner.scene?.menu && (kind !== 'action' || owner.tag !== 'command' || systemItem(owner) || !existing || dest.id !== responderId(doc, owner))) {
		throw new Error('Connect a menu command to an existing First Responder action.');
	}
	if (kind === 'outlet') {
		if (owner.connections.some(c => c.property === name && (!collection || c.kind !== 'outletCollection' || c.destination === dest.id))) {
			throw new Error('This outlet is already connected.');
		}
		return { owner, spec: { name: collection ? 'outletCollection' : 'outlet', attrs: [['property', name], ['destination', dest.id], ...(collection ? [['collectionClass', 'NSMutableArray']] : []), ['id', id]] } };
	}
	const events = actionEvents(owner);
	if (event && !events.includes(event)) throw new Error('This event is not available on the selected control.');
	// Interface Builder silently keeps only the last action of a menu command.
	if (owner.tag === 'command' && owner.connections.some(c => c.kind === 'action')) {
		throw new Error('This command already has an action. Edit it in Connections.');
	}
	const type = event ?? events[0];
	const selector = existing ? name : `${name}:`;
	if (owner.connections.some(c => c.selector === selector && c.eventType === type && c.destination === dest.id)) throw new Error('This action is already connected.');
	return { owner, spec: { name: 'action', attrs: [['selector', selector], ['destination', dest.id], ...(type ? [['eventType', type]] : []), ['id', id]] } };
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

function validSegueOptions({ kind, to, relationship, unwindAction, customClass, customModule }) {
	if ((kind === 'relationship') !== (relationship !== undefined)) return false;
	if (kind === 'custom') {
		if (!validClass(customClass) || (customModule !== undefined && !validIdent(customModule))) return false;
	} else if (customClass !== undefined || customModule !== undefined) return false;
	if (kind === 'unwind') return to === undefined && validUnwindAction(unwindAction);
	return unwindAction === undefined && to !== undefined && ['show', 'showDetail', 'presentation', 'popover', 'custom', 'relationship', 'embed'].includes(kind);
}

function addUnwind(doc, source, { identifier, unwindAction }) {
	const context = need(unwindContext(doc, source), 'Choose a controller or a control with an available Exit.');
	if (source.connections.some(c => c.segueKind === 'unwind' && xml.attr(c.el, 'unwindAction') === unwindAction && c.identifier === identifier)) {
		throw new Error('This unwind action is already connected.');
	}
	const next = idFactory(doc);
	const exit = context.id ?? next();
	const attrs = [['destination', exit], ['kind', 'unwind'], ['unwindAction', unwindAction], ['identifier', identifier], ['id', next()]];
	const edits = addConnectionEdits(doc, source, { name: 'segue', attrs });
	if (!context.id) edits.push(...insertSpec(doc, context.objects, {
		name: 'exit', attrs: [['id', exit], ['userLabel', 'Exit'], ['sceneMemberID', 'exit']],
	}));
	return edits;
}

/** A new segue to a controller or to the source scene's Exit. */
function addSegue(doc, options) {
	const { from, to, kind, identifier, relationship, customClass, customModule } = options;
	const source = need(doc.objects.get(from), 'The object is gone.');
	if (source.scene?.menu) throw new Error('A menu cannot start a segue.');
	if (source.reference) throw new Error('A storyboard reference can only be a destination.');
	if (!validSegueOptions(options)) {
		throw new Error('Unknown segue kind.');
	}
	if (identifier !== undefined && !/^[\w .-]{1,80}$/.test(identifier)) {
		throw new Error('The identifier may hold letters, digits, spaces, dots, dashes and underscores.');
	}
	if (doc.launchScreen || doc.kind !== 'storyboard') throw new Error('Add segues to a storyboard, outside the launch screen.');
	if (kind === 'unwind') return addUnwind(doc, source, options);
	const target = need(doc.objects.get(to), 'The object is gone.');
	if (target.kind !== 'controller' || (target.reference && !editableReference(doc, target))) {
		throw new Error('A segue goes to a view controller.');
	}
	if (source.scene === target.scene) throw new Error('Select another scene.');
	const popover = kind === 'popover';
	const spec = { name: 'segue', attrs: [['destination', target.id], ['kind', popover ? 'popoverPresentation' : kind], ['identifier', identifier], ['id', idFactory(doc)()]] };
	if (kind === 'custom') spec.attrs.push(['customClass', customClass], ['customModule', customModule]);
	if (kind === 'relationship' || kind === 'embed') {
		const options = relationships(doc, source);
		const role = kind === 'embed' ? 'embed' : relationship;
		if ((role === 'embed') !== (kind === 'embed') || !options?.roles.some(r => r.value === role) || !options.choices.some(item => item.value === target.id)) {
			throw new Error('Choose a free controller and an available relationship.');
		}
		if (kind === 'relationship') spec.attrs.push(['relationship', role]);
	}
	if (popover) {
		if (doc.platform === 'tvos') throw new Error('Popover presentations are not available on tvOS.');
		spec.attrs.push(need(popoverAnchor(source), 'Choose a view or bar button to anchor this popover.'));
		spec.kids = [{ name: 'popoverArrowDirection', attrs: [['key', 'popoverArrowDirection'], ...['up', 'down', 'left', 'right'].map(side => [side, 'YES'])] }];
	}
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

module.exports = { validIdent, validClass, validSelector, validUnwindAction, validSegueOptions, locate, findSwiftClass, swiftOutline, objcEdits, hasMember, hasAction, declaresClass, connectionElement, addConnectionEdits, addSegue, launchScreenIssues, outletType, IDENT, CLASS_NAME, EVENTS, blank };
