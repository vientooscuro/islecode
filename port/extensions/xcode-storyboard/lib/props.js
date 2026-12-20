'use strict';
// Reads the inspector's fields from an element and turns a field change into text edits. The value is checked against the
// field's type here, and the page never names an attribute. Look up the field again on the current object.
const xml = require('./xml');
const { SIZE_FIELDS } = require('./schema');
const { fieldsOf, segments, editSegments, referenceValue } = require('./inspector-fields');
const { ibNumber } = require('./format');
const { isSystemColor, SYSTEM_COLORS } = require('./colors');

const { attr, child } = xml;

// Properties whose absent attribute means YES (UIView's defaults and a few controls').
const DEFAULT_YES = new Set(['translatesAutoresizingMaskIntoConstraints', 'insetsLayoutMarginsFromSafeArea', 'userInteractionEnabled', 'opaque', 'autoresizesSubviews', 'clearsContextBeforeDrawing', 'enabled', 'continuous', 'bounces', 'scrollEnabled', 'showsHorizontalScrollIndicator', 'showsVerticalScrollIndicator', 'allowsSelection', 'editable', 'selectable', 'automaticallyAdjustsScrollViewInsets']);
const UNDER = {
	accessibilityConfiguration: 'accessibility', traits: 'accessibilityTraits', isElement: 'bool',
	textInputTraits: 'textInputTraits', configuration: 'buttonConfiguration', dataDetectorTypes: 'dataDetectorType',
	autoresizingMask: 'autoresizingMask',
	shadowOffset: 'size', titleShadowOffset: 'size', contentOffset: 'size', edgesForExtendedLayout: 'extendedEdge',
	date: 'date', minimumDate: 'date', maximumDate: 'date', itemSize: 'size', estimatedItemSize: 'size', headerReferenceSize: 'size', footerReferenceSize: 'size',
};
const DEFAULT_COORDS = {
	shadowOffset: { width: 0, height: -1 }, titleShadowOffset: { width: 0, height: -1 }, itemSize: { width: 50, height: 50 },
};
const REFERENCE_DATE = Date.UTC(2001, 0, 1);
const INSETS = ['top', 'leading', 'bottom', 'trailing'];
const insetKeys = field => field.tag === 'inset' ? { minX: 'leading', minY: 'top', maxX: 'trailing', maxY: 'bottom' } : { top: 'top', leading: 'leading', bottom: 'bottom', trailing: 'trailing' };
const FONT_STYLES = ['UICTFontTextStyleTitle0', 'UICTFontTextStyleTitle1', 'UICTFontTextStyleTitle2', 'UICTFontTextStyleTitle3', 'UICTFontTextStyleHeadline', 'UICTFontTextStyleSubhead', 'UICTFontTextStyleBody', 'UICTFontTextStyleCallout', 'UICTFontTextStyleFootnote', 'UICTFontTextStyleCaption1', 'UICTFontTextStyleCaption2'];
const MAX_TEXT = 100000;

const byKey = (el, key) => el.kids.find(kid => kid.t === 'e' && attr(kid, 'key') === key);

/** Finds a field of the element's class by id, in the identity list or any section. */
function findField(tag, id, doc, entry) {
	const { identity, sections } = fieldsOf(tag, doc, entry);
	const size = !entry || entry.kind === 'view' ? SIZE_FIELDS : [];
	return identity.find(field => field.id === id) ?? sections.flatMap(section => section.fields).find(field => field.id === id) ?? size.find(field => field.id === id);
}

const accessChild = field => field.under === 'isElement' || field.under === 'traits';
const keyed = (el, key) => el.kids.find(kid => kid.t === 'e' && kid.name === UNDER[key] && (attr(kid, 'key') === key || attr(kid, 'key') === undefined));

function holderOf(el, field) {
	el = field.source ?? el;
	if (field.under) {
		if (accessChild(field)) el = keyed(el, 'accessibilityConfiguration');
		return el && keyed(el, field.under);
	}
	if (field.state) {
		return el.kids.find(kid => kid.t === 'e' && kid.name === 'state' && attr(kid, 'key') === field.state);
	}
	return el;
}

function addHolder(doc, el, field, value, kids) {
	const key = field.state ?? field.under;
	const name = field.state ? 'state' : UNDER[key];
	const attrs = [['key', key]];
	if (name === 'size') {
		for (const axis of ['width', 'height']) attrs.push([axis, field.attr === axis ? value : ibNumber(DEFAULT_COORDS[key]?.[axis] ?? 0)]);
	} else if (key === 'edgesForExtendedLayout') {
		// No mask means all edges. In an explicit mask, an omitted edge is off.
		for (const side of ['top', 'left', 'bottom', 'right']) if (side !== field.attr || value === 'YES') attrs.push([side, 'YES']);
	} else {
		if (key === 'configuration' && field.attr !== 'style') attrs.push(['style', 'plain']);
		if (value !== undefined) attrs.push([field.attr, value]);
	}
	const spec = { name, attrs, kids };
	if (accessChild(field)) {
		const parent = keyed(el, 'accessibilityConfiguration');
		return parent ? addChild(doc, parent, spec) : addChild(doc, el, { name: 'accessibility', attrs: [['key', 'accessibilityConfiguration']], kids: [spec] });
	}
	return addChild(doc, field.source ?? el, spec);
}

function actualImage(el, field) {
	if (el && field.attr && /(?:^image|Image)$/.test(field.attr) && attr(el, field.attr) === undefined) {
		const ref = byKey(el, field.attr);
		if (ref?.name === 'imageReference') return ref;
	}
}

function readDate(value) {
	const date = new Date(REFERENCE_DATE + Number(value) * 1000);
	return Number.isFinite(date.valueOf()) ? date.toISOString().replace('.000Z', 'Z') : undefined;
}

function dateSeconds(text) {
	if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?Z)?$/.test(text)) {
		throw new Error('Use a UTC date such as 2026-01-01 or 2026-01-01T12:00:00Z.');
	}
	const date = new Date(text);
	if (!Number.isFinite(date.valueOf()) || !date.toISOString().startsWith(text.slice(0, 10))) {
		throw new Error('The date is invalid.');
	}
	return ibNumber((date.valueOf() - REFERENCE_DATE) / 1000);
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
	if (field.segmentCount) return segments(el).length;
	if (field.list) {
		const list = child(el, field.list);
		return list ? xml.childrenNamed(list, 'string').map(item => xml.textOf(doc.xml, item)).join('\n') : '';
	}
	const holder = holderOf(el, field);
	if (field.type === 'color') {
		return readColor(holder && byKey(holder, field.key));
	}
	if (field.type === 'font') {
		return readFont(byKey(el, field.key));
	}
	if (field.childText) {
		const found = byKey(el, field.childText);
		return found?.name === 'string' ? xml.textOf(doc.xml, found) : attr(el, field.childText) ?? '';
	}
	if (field.type === 'insets') {
		const insets = byKey(el, field.key);
		return insets && Object.fromEntries(Object.entries(insetKeys(field)).map(([key, side]) => [side, Number(attr(insets, key) ?? 0)]));
	}
	const ref = actualImage(holder, field);
	if (ref) return attr(ref, 'image');
	const raw = holder && attr(holder, field.attr);
	if (field.date && raw !== undefined) return readDate(raw);
	if (raw === undefined && field.def !== undefined) {
		return field.def;
	}
	if (field.type === 'bool') {
		if (field.under === 'edgesForExtendedLayout' && !holder) return true;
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
			if (typeof value !== 'string' || value.length > MAX_TEXT || /[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]/u.test(value)) {
				fail(`${field.label} must be text.`);
			}
			if (field.date && value !== '') return dateSeconds(value);
			return value;
		case 'bool':
			if (typeof value !== 'boolean') {
				fail(`${field.label} must be on or off.`);
			}
			return value ? 'YES' : 'NO';
		case 'enum':
			if (typeof value !== 'string' || !(field.values.includes(value) || value === '')) {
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
			if (!objectOf(value) || !INSETS.every(side => typeof value[side] === 'number' && Math.abs(value[side]) <= 1e6)) {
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
			if (typeof value.name !== 'string' || !/^[\p{L}\p{N}\p{M}_ ./-]{1,200}$/u.test(value.name)) {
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
	if (at !== -1 && xml.indentOf(doc.text, kids[at]) === undefined) {
		return [{ start: kids[at].s, end: kids[at].s, text: xml.render(spec, '') }];
	}
	return xml.insertChild(doc.xml, parent, spec, at === -1 ? undefined : at);
}

/** Replaces or adds the child element `spec` (keyed), or removes it when spec is undefined. */
function setKeyed(doc, parent, key, spec) {
	const found = byKey(parent, key);
	if (!found) {
		return spec ? addChild(doc, parent, spec) : [];
	}
	if (attr(found, 'id') !== undefined || !['color', 'fontDescription', 'nil', 'inset', 'directionalEdgeInsets'].includes(found.name) || xml.elements(found).length) {
		throw new Error('This property contains another object.');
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

function editStrings(doc, el, key, value) {
	const existing = child(el, key);
	const titles = value ? value.split(/\r?\n/) : [];
	if (titles.length > 256) throw new Error('There are too many scope titles.');
	if (existing && (attr(existing, 'id') !== undefined || xml.elements(existing).some(kid => kid.name !== 'string' || kid.attrs.length || xml.elements(kid).length))) {
		throw new Error('The scope titles contain other objects.');
	}
	const spec = { name: key, kids: titles.map(text => ({ name: 'string', text })) };
	const edits = [];
	if (existing && !titles.length) {
		edits.push(...xml.removeElement(doc.xml, existing));
	} else if (existing) {
		const indent = xml.indentOf(doc.text, existing) ?? '';
		edits.push({ start: existing.s, end: existing.e, text: xml.render(spec, indent, xml.eolOf(doc.text)).slice(indent.length) });
	} else if (titles.length) {
		edits.push(...addChild(doc, el, spec));
	}
	if (Number(attr(el, 'selectedScopeButtonIndex')) >= titles.length) edits.push(...xml.removeAttr(doc.xml, el, 'selectedScopeButtonIndex'));
	return edits;
}

/** Edits for setting `field` of `entry` to `value` (already coerced). */
function editsFor(doc, entry, field, coerced) {
	const el = entry.el;
	const holder = holderOf(el, field);
	if (field.segmentCount) return editSegments(doc, el, Number(coerced));
	if (field.list) return editStrings(doc, el, field.list, coerced);
	if (field.type === 'color') {
		let edits = [];
		if (coerced.kind === 'system') {
			edits = [...ensureSystemColor(doc, coerced.name), ...ensureCapability(doc)];
		}
		const spec = colorSpec(field.key, coerced);
		return [...edits, ...(holder ? setKeyed(doc, holder, field.key, spec) : addHolder(doc, el, field, undefined, [spec]))];
	}
	if (field.type === 'font') {
		return setKeyed(doc, el, field.key, fontSpec(field.key, coerced));
	}
	if (field.type === 'insets') {
		const sides = Object.entries(insetKeys(field)).map(([key, side]) => [key, ibNumber(coerced[side])]);
		return setKeyed(doc, el, field.key, { name: field.tag, attrs: [['key', field.key], ...sides] });
	}
	if (field.childText) {
		const found = byKey(el, field.childText);
		if (found) {
			if (found.name !== 'string' || attr(found, 'id') !== undefined || found.kids.some(kid => kid.t !== 't')) throw new Error('This text contains other objects.');
			return found.self ? [{ start: found.s, end: found.e, text: xml.render({ name: 'string', attrs: [['key', field.childText]], text: coerced }, '') }] : [{ start: found.oe, end: found.cs, text: coerced.replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]) }];
		}
		if (attr(el, field.childText) !== undefined) return xml.setAttr(doc.xml, el, field.childText, coerced);
		return addChild(doc, el, { name: 'string', attrs: [['key', field.childText]], text: coerced });
	}
	const clear = !field.additional && (field.type === 'string' || field.type === 'enum') && coerced === '';
	if (!holder) {
		return clear ? [] : addHolder(doc, el, field, coerced);
	}
	const ref = actualImage(holder, field);
	if (ref) {
		if (attr(ref, 'id') !== undefined || xml.elements(ref).length) throw new Error('The image contains another object.');
		return clear ? xml.removeElement(doc.xml, ref) : xml.setAttr(doc.xml, ref, 'image', coerced);
	}
	if (clear) {
		const left = holder.attrs.filter(a => a.n !== field.attr && a.n !== 'key');
		if (field.date || field.under === 'isElement' || (field.under === 'accessibilityConfiguration' && left.length === 0 && holder.kids.length === 0)) {
			return xml.removeElement(doc.xml, holder);
		}
		return xml.removeAttr(doc.xml, holder, field.attr);
	}
	const edits = xml.setAttr(doc.xml, holder, field.attr, coerced);
	if (holder.name === 'segment' && (field.attr === 'title' || field.attr === 'image')) {
		edits.push(...xml.removeAttr(doc.xml, holder, field.attr === 'title' ? 'image' : 'title'));
	}
	return edits;
}

function checkRelated(doc, entry, field, value, coerced) {
	if (field.additional && typeof value === 'string' && referenceValue(doc, value)) throw new Error('A scalar property cannot be an object reference.');
	if (field.id === 'selectedSegmentIndex' && value >= segments(entry.el).length) throw new Error('This segment does not exist.');
	if (field.id === 'selectedScopeButtonIndex') {
		const scopes = child(entry.el, 'scopeButtonTitles');
		if (!scopes || value >= xml.childrenNamed(scopes, 'string').length) throw new Error('This scope does not exist.');
	}
	if (entry.tag === 'textView' && value === true) {
		if (field.under === 'dataDetectorTypes' && attr(entry.el, 'editable') !== 'NO') throw new Error('Turn off Editable before enabling data detection.');
		if (field.id === 'editable' && keyed(entry.el, 'dataDetectorTypes')?.attrs.some(a => a.v === 'YES')) throw new Error('Turn off data detection before enabling Editable.');
	}
	if (field.id === 'minuteInterval' && 60 % value !== 0) throw new Error('The minute interval must divide evenly into an hour.');
	if (field.date && coerced) {
		const date = key => {
			const element = keyed(entry.el, key);
			return field.id === key ? Number(coerced) : element ? Number(attr(element, 'timeIntervalSinceReferenceDate')) : undefined;
		};
		if (date('minimumDate') > date('maximumDate')) throw new Error('The minimum date must be before the maximum date.');
		if (field.id === 'date' && (date('date') < date('minimumDate') || date('date') > date('maximumDate'))) throw new Error('The date is outside the selected range.');
	}
}

function unchanged(value, current) {
	if (value === current && value !== undefined) return true;
	if (!objectOf(current) || !objectOf(value)) return false;
	const keys = Object.keys(current);
	return keys.length === Object.keys(value).length && keys.every(name => current[name] === value[name]);
}

/** Applies a field edit: the entry's class gives the field, the value is checked, the edits come back. */
function setField(doc, entry, fieldId, value) {
	const field = findField(entry.tag, fieldId, doc, entry);
	if (!field) {
		throw new Error('This object has no such property.');
	}
	if (unchanged(value, readField(doc, entry, field))) return [];
	const coerced = coerce(field, value);
	checkRelated(doc, entry, field, value, coerced);
	const edits = editsFor(doc, entry, field, coerced);
	if (field.date && field.id === 'date') {
		edits.push(...(coerced ? xml.setAttr(doc.xml, entry.el, 'useCurrentDate', 'NO') : xml.removeAttr(doc.xml, entry.el, 'useCurrentDate')));
	}
	return edits;
}

module.exports = { colorSpecOf: colorSpec, coerceColor, fieldsOf, findField, readField, readColor, readFont, setField, coerce, DEFAULT_YES, FONT_STYLES, holderOf };
