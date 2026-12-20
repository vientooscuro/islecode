'use strict';
// Reads the inspector's fields from an element and turns a field change into text edits. The value is checked against the
// field's type here, and the page never names an attribute: a field id is looked up in schema.js.
const xml = require('./xml');
const { classOf, SIZE_FIELDS } = require('./schema');
const { ibNumber } = require('./format');
const { isSystemColor, SYSTEM_COLORS } = require('./colors');

const { attr, child } = xml;

// Properties whose absent attribute means YES (UIView's defaults and a few controls').
const DEFAULT_YES = new Set(['translatesAutoresizingMaskIntoConstraints', 'insetsLayoutMarginsFromSafeArea', 'userInteractionEnabled', 'opaque', 'autoresizesSubviews', 'clearsContextBeforeDrawing', 'enabled', 'continuous', 'bounces', 'scrollEnabled', 'showsHorizontalScrollIndicator', 'showsVerticalScrollIndicator', 'allowsSelection', 'hidesWhenStopped', 'editable', 'selectable', 'definesPresentationContext', 'extendedLayoutIncludesOpaqueBars', 'automaticallyAdjustsScrollViewInsets']);
const UNDER = { accessibilityConfiguration: 'accessibility', textInputTraits: 'textInputTraits', configuration: 'buttonConfiguration' };
const FONT_STYLES = ['UICTFontTextStyleTitle0', 'UICTFontTextStyleTitle1', 'UICTFontTextStyleTitle2', 'UICTFontTextStyleTitle3', 'UICTFontTextStyleHeadline', 'UICTFontTextStyleSubhead', 'UICTFontTextStyleBody', 'UICTFontTextStyleCallout', 'UICTFontTextStyleFootnote', 'UICTFontTextStyleCaption1', 'UICTFontTextStyleCaption2'];
const MAX_TEXT = 100000;

const byKey = (el, key) => el.kids.find(kid => kid.t === 'e' && attr(kid, 'key') === key);

function fieldsOf(tag) {
	const cls = classOf(tag);
	if (!cls) {
		return { identity: [], sections: [] };
	}
	return { identity: cls.identity, sections: cls.sections };
}

/** Finds a field of the element's class by id, in the identity list or any section. */
function findField(tag, id) {
	const { identity, sections } = fieldsOf(tag);
	return identity.find(field => field.id === id) ?? sections.flatMap(section => section.fields).find(field => field.id === id) ?? SIZE_FIELDS.find(field => field.id === id);
}

/** The element a field's attribute lives on: the element, or its `under` or `state` child; undefined when absent. */
function holderOf(el, field) {
	if (field.under) {
		const tag = UNDER[field.under];
		return el.kids.find(kid => kid.t === 'e' && kid.name === tag && (attr(kid, 'key') === field.under || attr(kid, 'key') === undefined));
	}
	if (field.state) {
		return el.kids.find(kid => kid.t === 'e' && kid.name === 'state' && attr(kid, 'key') === field.state);
	}
	return el;
}

function readColor(el) {
	if (!el) {
		return { kind: 'default' };
	}
	if (el.name === 'nil') {
		return { kind: 'default' };
	}
	const system = attr(el, 'systemColor');
	if (system !== undefined) {
		return { kind: 'system', name: system };
	}
	const name = attr(el, 'name');
	if (name !== undefined) {
		return { kind: 'named', name };
	}
	const n = key => Number(attr(el, key));
	if (attr(el, 'red') !== undefined) {
		return { kind: 'rgb', r: n('red'), g: n('green'), b: n('blue'), a: attr(el, 'alpha') === undefined ? 1 : n('alpha'), space: attr(el, 'customColorSpace') ?? attr(el, 'colorSpace') };
	}
	if (attr(el, 'white') !== undefined) {
		return { kind: 'gray', w: n('white'), a: attr(el, 'alpha') === undefined ? 1 : n('alpha') };
	}
	return { kind: 'default' };
}

function readFont(el) {
	if (!el) {
		return { kind: 'default' };
	}
	const type = attr(el, 'type');
	const size = attr(el, 'pointSize') === undefined ? undefined : Number(attr(el, 'pointSize'));
	if (attr(el, 'style') !== undefined) {
		return { kind: 'style', style: attr(el, 'style') };
	}
	if (type === 'system' || type === 'boldSystem' || type === 'italicSystem') {
		return { kind: type, size };
	}
	if (attr(el, 'name') !== undefined) {
		return { kind: 'custom', name: attr(el, 'name'), size };
	}
	return { kind: 'default' };
}

/** The value of a field now: a string, a boolean, a number, a color or font descriptor, or undefined when unset. */
function readField(doc, entry, field) {
	const el = entry.el;
	if (field.type === 'color') {
		const holder = field.state ? holderOf(el, field) : el;
		return readColor(holder && byKey(holder, field.key));
	}
	if (field.type === 'font') {
		return readFont(byKey(el, field.key));
	}
	if (field.childText) {
		const found = byKey(el, field.childText);
		return found ? xml.textOf(doc.xml, found) : '';
	}
	if (field.type === 'insets') {
		const insets = byKey(el, field.key);
		const n = name => Number(attr(insets, name) ?? 0);
		return insets ? { top: n('top'), leading: n('leading'), bottom: n('bottom'), trailing: n('trailing') } : undefined;
	}
	const holder = holderOf(el, field);
	const raw = holder && attr(holder, field.attr);
	if (raw === undefined && field.def !== undefined && field.type !== 'bool') {
		return field.def;
	}
	if (field.type === 'bool') {
		return raw === undefined ? DEFAULT_YES.has(field.attr) : raw === 'YES';
	}
	if (raw === undefined) {
		return undefined;
	}
	if (field.type === 'number' || field.type === 'int') {
		const value = Number(raw);
		return Number.isFinite(value) ? value : undefined;
	}
	return raw;
}

const objectOf = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unit = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

/** Checks a value for a field and returns it in the form edits use, or throws a message the user can read. */
function coerce(field, value) {
	const fail = message => {
		throw new Error(message);
	};
	switch (field.type) {
		case 'string':
		case 'text':
			if (typeof value !== 'string' || value.length > MAX_TEXT) {
				fail(`${field.label} must be text.`);
			}
			return value;
		case 'bool':
			if (typeof value !== 'boolean') {
				fail(`${field.label} must be on or off.`);
			}
			return value ? 'YES' : 'NO';
		case 'enum':
			if (typeof value !== 'string' || !(field.values.includes(value) || (value === '' && field.optionalEmpty))) {
				fail(`${field.label} is not one of its values.`);
			}
			return value;
		case 'number':
		case 'int':
			if (typeof value !== 'number' || !Number.isFinite(value) || (field.type === 'int' && !Number.isInteger(value)) || (field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max) || Math.abs(value) > 1e9) {
				fail(`${field.label} is not a valid number.`);
			}
			return field.type === 'int' ? String(value) : ibNumber(value);
		case 'color':
			return coerceColor(value);
		case 'insets':
			if (!objectOf(value) || !['top', 'leading', 'bottom', 'trailing'].every(side => typeof value[side] === 'number' && Math.abs(value[side]) <= 1e6)) {
				fail('Margins are four numbers.');
			}
			return { top: value.top, leading: value.leading, bottom: value.bottom, trailing: value.trailing };
		case 'font':
			return coerceFont(value);
		default:
			return fail('Unknown field type.');
	}
}

function coerceColor(value) {
	if (!objectOf(value)) {
		throw new Error('A color is expected.');
	}
	switch (value.kind) {
		case 'default':
			return { kind: 'default' };
		case 'system':
			if (typeof value.name !== 'string' || !isSystemColor(value.name)) {
				throw new Error('Unknown system color.');
			}
			return { kind: 'system', name: value.name };
		case 'named':
			if (typeof value.name !== 'string' || !/^[\w .-]{1,100}$/.test(value.name)) {
				throw new Error('Unknown named color.');
			}
			return { kind: 'named', name: value.name };
		case 'rgb':
			if (![value.r, value.g, value.b, value.a].every(unit)) {
				throw new Error('Color components are between 0 and 1.');
			}
			return { kind: 'rgb', r: value.r, g: value.g, b: value.b, a: value.a };
		case 'gray':
			if (!unit(value.w) || !unit(value.a)) {
				throw new Error('Color components are between 0 and 1.');
			}
			return { kind: 'gray', w: value.w, a: value.a };
		default:
			throw new Error('Unknown color kind.');
	}
}

function coerceFont(value) {
	if (!objectOf(value)) {
		throw new Error('A font is expected.');
	}
	const size = value.size;
	const okSize = typeof size === 'number' && Number.isFinite(size) && size > 0 && size <= 1000;
	switch (value.kind) {
		case 'default':
			return { kind: 'default' };
		case 'system':
		case 'boldSystem':
		case 'italicSystem':
			if (!okSize) {
				throw new Error('The font size is not valid.');
			}
			return { kind: value.kind, size };
		case 'style':
			if (!FONT_STYLES.includes(value.style)) {
				throw new Error('Unknown text style.');
			}
			return { kind: 'style', style: value.style };
		case 'custom':
			if (!okSize || typeof value.name !== 'string' || !/^[A-Za-z0-9 _.-]{1,100}$/.test(value.name)) {
				throw new Error('The font is not valid.');
			}
			return { kind: 'custom', name: value.name, size };
		default:
			throw new Error('Unknown font kind.');
	}
}

const rgbText = color => [['red', ibNumber(color.r)], ['green', ibNumber(color.g)], ['blue', ibNumber(color.b)], ['alpha', ibNumber(color.a)], ['colorSpace', 'custom'], ['customColorSpace', 'sRGB']];

function colorSpec(key, color) {
	switch (color.kind) {
		case 'default':
			return { name: 'nil', attrs: [['key', key]] };
		case 'system':
			return { name: 'color', attrs: [['key', key], ['systemColor', color.name]] };
		case 'named':
			return { name: 'color', attrs: [['key', key], ['name', color.name]] };
		case 'rgb':
			return { name: 'color', attrs: [['key', key], ...rgbText(color)] };
		default:
			return { name: 'color', attrs: [['key', key], ['white', ibNumber(color.w)], ['alpha', ibNumber(color.a)], ['colorSpace', 'custom'], ['customColorSpace', 'genericGamma22GrayColorSpace']] };
	}
}

function fontSpec(key, font) {
	const size = font.size === undefined ? undefined : ibNumber(font.size);
	switch (font.kind) {
		case 'default':
			return undefined;
		case 'style':
			return { name: 'fontDescription', attrs: [['key', key], ['style', font.style]] };
		case 'custom':
			return { name: 'fontDescription', attrs: [['key', key], ['name', font.name], ['family', font.name.split('-')[0]], ['pointSize', size]] };
		default:
			return { name: 'fontDescription', attrs: [['key', key], ['type', font.kind], ['pointSize', size]] };
	}
}

// New property elements go before the elements Interface Builder writes last.
const LATE = ['userDefinedRuntimeAttributes', 'connections', 'variation', 'constraints'];

function addChild(doc, parent, spec) {
	const kids = xml.elements(parent);
	const at = kids.findIndex(kid => LATE.includes(kid.name));
	return xml.insertChild(doc.xml, parent, spec, at === -1 ? undefined : at);
}

/** Replaces or adds the child element `spec` (keyed), or removes it when spec is undefined. */
function setKeyed(doc, parent, key, spec) {
	const found = byKey(parent, key);
	if (!found) {
		return spec ? addChild(doc, parent, spec) : [];
	}
	if (!spec) {
		return xml.removeElement(doc.xml, found);
	}
	return [{ start: found.s, end: found.e, text: xml.render(spec, '') }];
}

/** The resources entry a system color needs so that Xcode and ibtool resolve it. */
function ensureSystemColor(doc, name) {
	const resources = child(doc.root, 'resources');
	if (resources && xml.childrenNamed(resources, 'systemColor').some(el => attr(el, 'name') === name)) {
		return [];
	}
	const [r, g, b, a] = SYSTEM_COLORS[name][0];
	const entry = { name: 'systemColor', attrs: [['name', name]], kids: [{ name: 'color', attrs: [...rgbText({ r, g, b, a })] }] };
	if (resources) {
		return xml.insertChild(doc.xml, resources, entry);
	}
	return xml.insertChild(doc.xml, doc.root, { name: 'resources', kids: [entry] });
}

function ensureCapability(doc) {
	const dependencies = child(doc.root, 'dependencies');
	if (!dependencies || xml.childrenNamed(dependencies, 'capability').some(el => attr(el, 'name') === 'System colors in document resources')) {
		return [];
	}
	return xml.insertChild(doc.xml, dependencies, { name: 'capability', attrs: [['name', 'System colors in document resources'], ['minToolsVersion', '11.0']] });
}

/** Edits for setting `field` of `entry` to `value` (already coerced). */
function editsFor(doc, entry, field, coerced) {
	const el = entry.el;
	if (field.type === 'color') {
		let parent = el;
		let edits = [];
		if (field.state) {
			parent = holderOf(el, field);
			if (!parent) {
				return xml.insertChild(doc.xml, el, { name: 'state', attrs: [['key', field.state]], kids: coerced.kind === 'default' ? [] : [colorSpec(field.key, coerced)] });
			}
		}
		if (coerced.kind === 'system') {
			edits = [...ensureSystemColor(doc, coerced.name), ...ensureCapability(doc)];
		}
		const existing = byKey(parent, field.key);
		const spec = existing || coerced.kind !== 'default' ? colorSpec(field.key, coerced) : undefined;
		return [...edits, ...setKeyed(doc, parent, field.key, spec)];
	}
	if (field.type === 'font') {
		return setKeyed(doc, el, field.key, fontSpec(field.key, coerced));
	}
	if (field.type === 'insets') {
		return setKeyed(doc, el, field.key, { name: field.tag, attrs: [['key', field.key], ['top', ibNumber(coerced.top)], ['leading', ibNumber(coerced.leading)], ['bottom', ibNumber(coerced.bottom)], ['trailing', ibNumber(coerced.trailing)]] });
	}
	if (field.childText) {
		const found = byKey(el, field.childText);
		if (found) {
			return found.self ? [{ start: found.s, end: found.e, text: xml.render({ name: 'string', attrs: [['key', field.childText]], text: coerced }, '') }] : [{ start: found.oe, end: found.cs, text: coerced.replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]) }];
		}
		return addChild(doc, el, { name: 'string', attrs: [['key', field.childText]], text: coerced });
	}
	let holder = holderOf(el, field);
	const clear = (field.type === 'string' || field.type === 'enum') && coerced === '';
	if (!holder) {
		if (clear) {
			return [];
		}
		if (field.state) {
			return addChild(doc, el, { name: 'state', attrs: [['key', field.state], [field.attr, coerced]] });
		}
		const tag = UNDER[field.under];
		return addChild(doc, el, { name: tag, attrs: [['key', field.under], [field.attr, coerced]] });
	}
	if (clear) {
		const left = holder.attrs.filter(a => a.n !== field.attr && a.n !== 'key');
		if (field.under === 'accessibilityConfiguration' && left.length === 0 && holder.kids.length === 0) {
			return xml.removeElement(doc.xml, holder);
		}
		return xml.removeAttr(doc.xml, holder, field.attr);
	}
	if (field.type === 'bool' && attr(holder, field.attr) === undefined && (coerced === 'YES') === DEFAULT_YES.has(field.attr)) {
		return [];
	}
	return xml.setAttr(doc.xml, holder, field.attr, coerced);
}

/** Applies a field edit: the entry's class gives the field, the value is checked, the edits come back. */
function setField(doc, entry, fieldId, value) {
	const field = findField(entry.tag, fieldId);
	if (!field) {
		throw new Error('This object has no such property.');
	}
	return editsFor(doc, entry, field, coerce(field, value));
}

module.exports = { colorSpecOf: colorSpec, coerceColor, fieldsOf, findField, readField, readColor, readFont, setField, coerce, DEFAULT_YES, FONT_STYLES, holderOf };
