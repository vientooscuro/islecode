'use strict';
// Reads the inspector's fields from an element and turns a field change into text edits. The value is checked against the
// field's type here, and the page never names an attribute. Look up the field again on the current object.
const xml = require('./xml');
const { readSymbol, editSymbol } = require('./preferred-symbol');
const { SIZE_FIELDS } = require('./schema');
const { stringProperty } = require('./model');
const { fieldsOf, segments, editSegments, referenceValue, UNDER, PARENT, byKey, keyed, propertyKey, holderOf, pathParent, FONT_WEIGHTS } = require('./inspector-fields');
const { imageField, imageValue, editImage, pairedIndicator, ensureSymbolResource } = require('./images');
const { checkBarValue, clearAppearance } = require('./bar-appearance');
const { addCellSlot } = require('./cell-fields');
const { editListStyle } = require('./list-content');
const { checkLayoutField, editLayout } = require('./collection-layout');
const { editCellSize } = require('./collection-cell');
const { editMap } = require('./mapkit');
const { addButtons } = require('./button-groups');
const { appendItems } = require('./item-counts');
const { configurationMode, configurationOf, editConfigurationMode } = require('./button-mode');
const { addViewSlot } = require('./view-slots');
const { checkExternalKey } = require('./xib');
const { readWebMask, editWebMask } = require('./webkit');
const { readModifier, editKeyCommand } = require('./key-commands');
const { repairCommand } = require('./command-repair');
const { readAlternateModifier, editAlternateModifier } = require('./command-alternates');
const { readSplit, editSplit } = require('./split-controller');
const { idFactory } = require('./scenes');
const richText = require('./rich-text');
const { autoshrinkMode, editAutoshrink } = require('./text-sizing');
const { decodedInput, encodedInput, readPasswordRules, editPasswordRules } = require('./text-input');
const { defaultElement, readTrait, checkedAccessibility, editTrait } = require('./accessibility');
const { simulatedSizeMode, editSimulatedSize } = require('./simulated-size');
const { editSimulatedBar } = require('./simulated-bars');
const { editStretch } = require('./view-metrics');
const { layoutFields, editLayoutField } = require('./layout-guides');
const { editMenu, checkMenuIdentifier } = require('./main-menu');
const { editGesture } = require('./gestures');
const { textValue } = richText;
const textRuns = (el, source, key) => richText.textRuns(el, source, key, readColor);
const { ibNumber } = require('./format');
const { isSystemColor, SYSTEM_COLORS } = require('./colors');

const { attr, child } = xml;

// Properties whose absent attribute means YES (UIView's defaults and a few controls').
const DEFAULT_YES = new Set(['translatesAutoresizingMaskIntoConstraints', 'insetsLayoutMarginsFromSafeArea', 'userInteractionEnabled', 'opaque', 'autoresizesSubviews', 'clearsContextBeforeDrawing', 'enabled', 'continuous', 'bounces', 'scrollEnabled', 'showsHorizontalScrollIndicator', 'showsVerticalScrollIndicator', 'allowsSelection', 'editable', 'selectable', 'automaticallyAdjustsScrollViewInsets']);
const DEFAULT_COORDS = {
	shadowOffset: { width: 0, height: -1 }, titleShadowOffset: { width: 0, height: -1 }, itemSize: { width: 50, height: 50 },
};
const REFERENCE_DATE = Date.UTC(2001, 0, 1);
const { readInsets, coerceInsets, insetNode, insetSpec } = require('./insets');
const FONT_STYLES = ['UICTFontTextStyleTitle0', 'UICTFontTextStyleTitle1', 'UICTFontTextStyleTitle2', 'UICTFontTextStyleTitle3', 'UICTFontTextStyleHeadline', 'UICTFontTextStyleSubhead', 'UICTFontTextStyleBody', 'UICTFontTextStyleCallout', 'UICTFontTextStyleFootnote', 'UICTFontTextStyleCaption1', 'UICTFontTextStyleCaption2'];
const MAX_TEXT = 100000;

/** Finds a field of the element's class by id, in the identity list or any section. */
function findField(tag, id, doc, entry) {
	const { identity, sections } = fieldsOf(tag, doc, entry, id);
	const size = !entry || entry.kind === 'view' ? SIZE_FIELDS : [];
	return identity.find(field => field.id === id) ?? sections.flatMap(section => section.fields).find(field => field.id === id) ??
		size.find(field => field.id === id) ?? layoutFields(doc, entry).find(field => field.id === id);
}

function addHolder(doc, el, field, value, kids) {
	if (field.path) {
		const parent = pathParent(el, field.path);
		if (!parent || parent.index === field.path.length) throw new Error('This property has an ambiguous representation.');
		for (let i = field.path.length - 1; i >= parent.index; i--) {
			const [name, key] = field.path[i];
			const attrs = [['key', key]];
			if (i === field.path.length - 1 && value !== undefined) {
				if (name === 'offsetWrapper') {
					for (const axis of ['horizontal', 'vertical']) attrs.push([axis, field.attr === axis ? value : '0.0']);
				} else attrs.push([field.attr, value]);
			}
			kids = [{ name, attrs, kids }];
		}
		return addChild(doc, parent.el, kids[0]);
	}
	const key = field.state ?? field.under;
	const name = field.state ? 'state' : UNDER[key];
	const attrs = [['key', propertyKey(key)]];
	if (name === 'size') {
		for (const axis of ['width', 'height']) attrs.push([axis, field.attr === axis ? value : ibNumber(DEFAULT_COORDS[key]?.[axis] ?? 0)]);
	} else if (name === 'offsetWrapper') {
		for (const axis of ['horizontal', 'vertical']) attrs.push([axis, field.attr === axis ? value : '0.0']);
	} else if (key === 'edgesForExtendedLayout') {
		// No mask means all edges. In an explicit mask, an omitted edge is off.
		for (const side of ['top', 'left', 'bottom', 'right']) if (side !== field.attr || value === 'YES') attrs.push([side, 'YES']);
	} else {
		if (key === 'configuration' && field.attr !== 'style') attrs.push(['style', 'plain']);
		if (value !== undefined) attrs.push([field.attr, value]);
	}
	const spec = { name, attrs, kids };
	const parentKey = PARENT[key];
	if (parentKey) {
		const parent = keyed(el, parentKey);
		if (parent) return addChild(doc, parent, spec);
		const attrs = [['key', propertyKey(parentKey)]];
		if (parentKey === 'configuration') attrs.push(['style', 'plain']);
		return addChild(doc, el, { name: UNDER[parentKey], attrs, kids: [spec] });
	}
	return addChild(doc, field.source ?? el, spec);
}

// The popover's explicit content size is a typed value, independent of the freeform design canvas.
function editPreferredContentSize(doc, el, field, value) {
	const key = 'contentSizeForViewInPopover';
	const nodes = xml.elements(el).filter(node => attr(node, 'key') === key);
	const node = nodes[0];
	if (nodes.length > 1 || attr(el, key) !== undefined || (node && (node.name !== 'value' ||
		attr(node, 'type') !== 'size' || node.kids.length || node.attrs.some(a => ['id', 'reference', 'ref'].includes(a.n))))) {
		throw new Error('The preferred size is ambiguous or contains another object.');
	}
	if (!field.contentSize) return xml.setAttr(doc.xml, node, field.attr, value);
	if (value === 'YES') return node ? [] : addChild(doc, el, {
		name: 'value', attrs: [['key', key], ['type', 'size'], ['width', '0.0'], ['height', '0.0']],
	});
	if (!node) return [];
	if (node.attrs.some(a => !['key', 'type', 'width', 'height'].includes(a.n))) throw new Error('The preferred size contains additional properties.');
	return xml.removeElement(doc.xml, node);
}

function sizeMode(el, key) {
	const node = keyed(el, key);
	if (key === 'customSize') return node ? 'custom' : 'default';
	if (!node || (Number(attr(node, 'width')) === 0 && Number(attr(node, 'height')) === 0)) return 'none';
	return Number(attr(node, 'width')) === -1 && Number(attr(node, 'height')) === -1 ? 'automatic' : 'custom';
}

// IB uses (-1,-1) for an automatic estimate. Changing one axis also takes the other axis
// out of automatic mode, using the item's actual dimensions rather than a negative size.
function editSize(doc, el, field, value) {
	const key = field.sizeMode ?? field.under;
	const node = byKey(el, key);
	if (node && (node.name !== 'size' || attr(node, 'id') !== undefined || xml.elements(node).length)) {
		throw new Error('This size contains another object.');
	}
	if (field.sizeMode && (!value || value === 'none' || value === 'default')) {
		if (!node) return [];
		if (node.kids.length || node.attrs.some(a => !['key', 'width', 'height'].includes(a.n))) throw new Error('The size contains additional properties.');
		return xml.removeElement(doc.xml, node);
	}
	const base = byKey(el, key === 'customSize' ? 'frame' : 'itemSize');
	const dimensions = ['width', 'height'].map(axis => {
		if (value === 'automatic') return [axis, '-1'];
		if (axis === field.attr) return [axis, value];
		if (node && Number(attr(node, axis)) > 0) return [axis, attr(node, axis)];
		const fallback = base && Number(attr(base, axis));
		return [axis, ibNumber(fallback > 0 && fallback <= 1e9 ? fallback : DEFAULT_COORDS.itemSize[axis])];
	});
	if (node) return dimensions.flatMap(([axis, dimension]) => xml.setAttr(doc.xml, node, axis, dimension));
	return addChild(doc, el, { name: 'size', attrs: [['key', key], ...dimensions] });
}

function actualString(el, field) {
	if (!el || field.date || !(field.type === 'string' || field.type === 'text')) return;
	const key = field.childText ?? field.attr;
	if (!key || attr(el, key) !== undefined) return;
	const found = byKey(el, key);
	if (found?.name === 'string' && !found.kids.some(kid => kid.t !== 't') && attr(found, 'id') === undefined) return found;
}

function editString(doc, node, value) {
	if (node.self) {
		const slash = doc.text.lastIndexOf('/>', node.e);
		return [{ start: slash, end: node.e, text: `>${escapeText(value)}</string>` }];
	}
	return [{ start: node.oe, end: node.cs, text: escapeText(value) }];
}

const escapeText = value => value.replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch]);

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
		const weight = attr(el, 'weight');
		if (type === 'system' && FONT_WEIGHTS.includes(weight) && weight !== 'regular') {
			return weight === 'bold' ? { kind: 'boldSystem', size } : { kind: type, size, weight };
		}
		return { kind: type, size };
	}
	if (attr(el, 'name') !== undefined) {
		return { kind: 'custom', name: attr(el, 'name'), size };
	}
	return { kind: 'default' };
}

// UILabel's default is Standard. An explicit empty strategy means None.
function readStrategy(node) {
	if (!node || attr(node, 'standard') === 'YES') return 'standard';
	const push = attr(node, 'pushOut') === 'YES';
	if (attr(node, 'hangulWordPriority') === 'YES') return push ? 'hangulWordPriorityAndPushOut' : 'hangulWordPriority';
	return push ? 'pushOut' : 'none';
}

/** The value of a field now: a string, a boolean, a number, a color or font descriptor, or undefined when unset. */
function readField(doc, entry, field) {
	const el = field.layoutField ? field.source : entry.el;
	if (field.layoutMode) return field.layoutMode;
	if (field.repair) return 'keep';
	if (field.pasteTarget || field.menu || field.refresh) return field.def;
	if (field.symbolConfig) return readSymbol(field, readFont);
	if (field.id === 'autoshrink') return autoshrinkMode(el);
	if (field.newSlot || field.newKeyedButton) return;
	if (field.listStyle) return field.current;
	if (field.configurationMode) return configurationMode(el);
	if (field.modifierBit) return field.alternate ? readAlternateModifier(field.source ?? el, field.modifierBit) : readModifier(el, field.modifierBit);
	if (field.showAlternate) return false;
	if (field.id === 'localizationMode') return attr(el, 'localization') === 'NO' ? 'never' :
		attr(el, 'mirroring') === 'NO' ? 'withoutMirroring' : 'automatic';
	if (field.segmentCount) return segments(el).length;
	if (field.cellContent) return field.def;
	if (field.sizeMode) return sizeMode(el, field.sizeMode);
	if (field.split) return readSplit(entry, field);
	if (field.contentSize) return !!byKey(el, field.key);
	if (field.simulatedMode) return simulatedSizeMode(el);
	if (field.simulatedBar || field.buttonGroup || field.itemGroup || field.viewSlot || field.layout || field.gesture || field.mapField) return field.def;
	if (field.under === 'estimatedItemSize' && sizeMode(el, field.under) !== 'custom') return undefined;
	if (field.list) {
		const list = child(el, field.list);
		return list ? xml.childrenNamed(list, 'string').map(item => xml.textOf(doc.xml, item)).join('\n') : '';
	}
	const holder = holderOf(el, field);
	if (field.id === 'passwordRules') return readPasswordRules(doc, holder);
	if (field.under === 'traits') return readTrait(entry.tag, holder, field.attr);
	if (field.under === 'isElement' && !holder) return defaultElement(entry.tag);
	if (field.customAppearance) return Boolean(holder);
	if (field.strategies) return readStrategy(holder);
	if (field.positionMode) return holder ? 'custom' : 'default';
	if (field.webMask) return readWebMask(holder, field);
	if (field.textKey || field.run) return richText.readTextField(doc, holder, field, readColor);
	if (field.type === 'color') {
		return readColor(holder && byKey(holder, field.key));
	}
	if (field.type === 'font') {
		return readFont(holder && byKey(holder, field.key));
	}
	const string = actualString(holder, field);
	if (string) return textValue(holder, doc.text, field.childText ?? field.attr) ?? xml.textOf(doc.xml, string);
	if (field.childText) return holder ? attr(holder, field.childText) ?? '' : '';
	if (field.type === 'insets') {
		const insets = holder && (byKey(holder, field.key) ?? (field.fixedKey && byKey(holder, field.fixedKey)));
		return readInsets(field, insets);
	}
	if (field.imageEdit === 'source') return imageValue(holder, field.attr)?.symbol ? 'system' : 'asset';
	if (field.imageEdit === 'symbol') return undefined;
	if (imageField(field) && !field.additional && field.type === 'string') return imageValue(holder, field.attr)?.image;
	const raw = holder && attr(holder, field.attr);
	if (field.under === 'textInputTraits' && field.type === 'enum' && raw !== undefined) return decodedInput(field.id, raw);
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
			if (field.buttonGroup && typeof value === 'number' && value < field.min) fail('Select the button and use Delete to remove it.');
			if (field.itemGroup && typeof value === 'number' && value < field.min) fail('Select an item and use Delete to remove it.');
			if (typeof value !== 'number' || !Number.isFinite(value) || (field.type === 'int' && !Number.isInteger(value)) || (field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max) || Math.abs(value) > 1e9) {
				fail(`${field.label} is not a valid number.`);
			}
			return field.type === 'int' ? String(value) : ibNumber(value);
		case 'color':
			return coerceColor(value);
		case 'insets':
			return coerceInsets(field, value);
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
	if (value.weight !== undefined && (value.kind !== 'system' || !FONT_WEIGHTS.includes(value.weight))) throw new Error('The font weight is not valid.');
	switch (value.kind) {
		case 'default':
			return { kind: 'default' };
		case 'system':
		case 'boldSystem':
		case 'italicSystem':
			if (!okSize) {
				throw new Error('The font size is not valid.');
			}
			if (value.weight === 'bold') return { kind: 'boldSystem', size };
			return value.weight ? { kind: value.kind, size, weight: value.weight } : { kind: value.kind, size };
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
			return { name: 'fontDescription', attrs: [['key', key], ['type', font.kind], ...(font.weight ? [['weight', font.weight]] : []), ['pointSize', size]] };
	}
}

// New property elements go before the elements Interface Builder writes last.
const LATE = ['userDefinedRuntimeAttributes', 'connections', 'variation', 'constraints'];

function addChild(doc, parent, spec) {
	const kids = xml.elements(parent);
	if (spec.name === 'variation' && !parent.self && !doc.text.slice(parent.oe, parent.cs).includes('\n')) {
		return [{ start: parent.cs, end: parent.cs, text: xml.render(spec, '') }];
	}
	if (!kids.length && !parent.self && doc.text.slice(parent.oe, parent.cs).trim()) {
		// The XML helper replaces an empty element's contents. Keep a standalone comment or instruction.
		return [{ start: parent.cs, end: parent.cs, text: xml.render(spec, '') }];
	}
	const at = spec.name === 'variation' ? -1 : kids.findIndex(kid => LATE.includes(kid.name));
	if (at !== -1 && xml.indentOf(doc.text, kids[at]) === undefined) {
		return [{ start: kids[at].s, end: kids[at].s, text: xml.render(spec, '') }];
	}
	return xml.insertChild(doc.xml, parent, spec, at === -1 ? undefined : at);
}

const NUMBER_KEYS = new Set(['pointSize', 'red', 'green', 'blue', 'white', 'alpha', 'minX', 'maxX', 'minY', 'maxY', 'left', 'right', 'top', 'bottom', 'leading', 'trailing']);
const shapeOf = attrs => ['type', 'name', 'style', 'systemColor', 'white', 'red'].find(name => attrs.has(name));

/** Replaces or adds the child element `spec` (keyed), or removes it when spec is undefined. */
function setKeyed(doc, parent, key, spec) {
	const found = byKey(parent, key);
	if (!found) {
		return spec ? addChild(doc, parent, spec) : [];
	}
	if (attr(found, 'id') !== undefined || !['color', 'fontDescription', 'nil', 'inset', 'edgeInsets', 'directionalEdgeInsets'].includes(found.name) || xml.elements(found).length) {
		throw new Error('This property contains another object.');
	}
	if (!spec) {
		return xml.removeElement(doc.xml, found);
	}
	if (found.name === spec.name) {
		// Keep a font's weight and family, the original color space and unknown metadata when changing one value.
		const attrs = new Map(spec.attrs);
		const old = new Map(found.attrs.map(a => [a.n, a.v]));
		const shape = shapeOf(attrs);
		const font = spec.name === 'fontDescription';
		// Xcode accepts both encodings of a bold font. A size edit keeps the spelling in the file.
		const weightedBold = font && old.get('type') === 'system' && old.get('weight') === 'bold';
		const keepBold = weightedBold && attrs.get('type') === 'boldSystem';
		if (keepBold) attrs.set('type', 'system');
		if (shapeOf(old) === shape && (!font || old.get(shape) === attrs.get(shape))) {
			const edits = weightedBold && !keepBold && !attrs.has('weight') ? xml.removeAttr(doc.xml, found, 'weight') : [];
			for (const [name, value] of attrs) {
				if (['key', 'colorSpace', 'customColorSpace', 'family'].includes(name) || old.get(name) === value) continue;
				if (NUMBER_KEYS.has(name) && Number(old.get(name)) === Number(value)) continue;
				edits.push(...xml.setAttr(doc.xml, found, name, value));
			}
			return edits;
		}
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
	if (existing && (attr(existing, 'id') !== undefined || xml.elements(existing).some(kid => kid.name !== 'string' || attr(kid, 'id') !== undefined || kid.kids.some(node => node.t !== 't')))) {
		throw new Error('The scope titles contain other objects.');
	}
	const string = text => ({ name: 'string', text });
	const edits = [];
	if (existing && !titles.length && existing.attrs.length === 0 && !existing.kids.some(kid => kid.t === 'c' || kid.t === 'p')) {
		edits.push(...xml.removeElement(doc.xml, existing));
	} else if (existing) {
		const before = xml.elements(existing);
		for (const [index, item] of before.entries()) {
			if (index >= titles.length) edits.push(...xml.removeElement(doc.xml, item));
			else if (xml.textOf(doc.xml, item) !== titles[index]) edits.push(...editString(doc, item, titles[index]));
		}
		if (titles.length > before.length) {
			const indent = (xml.indentOf(doc.text, existing) ?? '') + '    ';
			const extra = titles.slice(before.length).map(text => xml.render(string(text), indent)).join(xml.eolOf(doc.text));
			edits.push(...xml.insertChild(doc.xml, existing, extra));
		}
	} else if (titles.length) {
		edits.push(...addChild(doc, el, { name: key, kids: titles.map(string) }));
	}
	if (Number(attr(el, 'selectedScopeButtonIndex')) >= titles.length) edits.push(...xml.removeAttr(doc.xml, el, 'selectedScopeButtonIndex'));
	return edits;
}

function editEffect(doc, el, field, style) {
	const vibrancy = child(el, 'vibrancyEffect');
	const parent = vibrancy ?? el;
	const blur = child(parent, 'blurEffect');
	if (field.under === 'blurEffect') {
		if (!style) style = 'regular';
		return blur ? xml.setAttr(doc.xml, blur, 'style', style) : addChild(doc, parent, { name: 'blurEffect', attrs: [['style', style]] });
	}
	if (vibrancy) {
		if (style) return xml.setAttr(doc.xml, vibrancy, 'style', style);
		if (vibrancy.attrs.some(a => a.n !== 'style') || vibrancy.kids.some(node => node !== blur && (node.t !== 't' || doc.text.slice(node.s, node.e).trim()))) {
			throw new Error('Vibrancy contains other properties.');
		}
		return [{ start: vibrancy.s, end: vibrancy.e, text: blur ? doc.text.slice(blur.s, blur.e) : '<blurEffect style="regular"/>' }];
	}
	if (!style) return [];
	const spec = { name: 'vibrancyEffect', attrs: [['style', style]], kids: [{ name: 'blurEffect', attrs: [['style', 'regular']] }] };
	// A vibrancy effect contains its blur effect. Keep any existing blur attributes byte-for-byte.
	if (!blur) return addChild(doc, el, spec);
	return [{ start: blur.s, end: blur.e, text: `<vibrancyEffect style="${xml.encode(style)}">${doc.text.slice(blur.s, blur.e)}</vibrancyEffect>` }];
}

/** A keyed child and any document resources it requires, for base properties and size-class overrides alike. */
function propertyElement(doc, field, coerced) {
	if (field.type === 'color') {
		const edits = coerced.kind === 'system' ? [...ensureSystemColor(doc, coerced.name), ...ensureCapability(doc)] : [];
		return { spec: colorSpec(field.key, coerced), edits };
	}
	if (field.type === 'font') return { spec: fontSpec(field.key, coerced), edits: [] };
	return { spec: insetSpec(field, coerced), edits: [] };
}

const hasContent = (doc, node) => !node.self && doc.text.slice(node.oe, node.cs).trim() !== '';

function editPositionMode(doc, el, holder, field, value) {
	if (value === 'custom') return holder ? [] : addHolder(doc, el, field, '0.0');
	if (!holder) return [];
	if (hasContent(doc, holder) || holder.attrs.some(a => !['key', 'horizontal', 'vertical'].includes(a.n))) {
		throw new Error('Resetting this position would remove other properties.');
	}
	return xml.removeElement(doc.xml, holder);
}

function editStrategy(doc, el, holder, field, value) {
	if (holder && (hasContent(doc, holder) || holder.attrs.some(a => a.n !== 'key' &&
		(!['standard', 'none', 'pushOut', 'hangulWordPriority'].includes(a.n) || !['YES', 'NO'].includes(a.v))))) {
		throw new Error('This line break strategy has additional properties or unsupported flags.');
	}
	const flags = field.strategies[value || 'standard'];
	if (!flags) return holder ? xml.removeElement(doc.xml, holder) : [];
	const spec = { name: 'lineBreakStrategy', attrs: [['key', 'lineBreakStrategy'], ...flags.map(flag => [flag, 'YES'])] };
	return holder ? [{ start: holder.s, end: holder.e, text: xml.render(spec, '') }] : addChild(doc, el, spec);
}

function editControlString(doc, holder, field, value) {
	if (!holder) return [];
	const key = field.childText ?? field.attr;
	const nodes = xml.elements(holder).filter(node => attr(node, 'key') === key);
	// IB can emit two identical keyed strings for a multiline tooltip. Keep both copies in sync.
	if ((nodes.length && attr(holder, key) !== undefined) || nodes.length > (field.id === 'toolTip' ? 2 : 1) ||
		nodes.some(node => node.name !== 'string' || node.attrs.length !== 1 || node.kids.some(kid => kid.t !== 't')) ||
		(nodes.length === 2 && xml.textOf(doc.xml, nodes[0]) !== xml.textOf(doc.xml, nodes[1]))) {
		throw new Error(`The ${field.label} value is ambiguous or contains additional metadata.`);
	}
	if (nodes.length) return nodes.flatMap(node => value ? editString(doc, node, value) : xml.removeElement(doc.xml, node));
	if (!value) return xml.removeAttr(doc.xml, holder, key);
	return xml.setAttr(doc.xml, holder, key, value);
}

/** Edits for setting `field` of `entry` to `value` (already coerced). */
function editsFor(doc, entry, field, coerced) {
	const el = field.layoutField ? field.source : entry.el;
	if (field.layoutMode) return editLayout(doc, entry, coerced);
	if (field.refresh) {
		const { addObject, deleteObject } = require('./structure');
		return coerced === 'YES' ? addObject(doc, entry.id, 'refreshControl').edits : deleteObject(doc, field.refresh.control.id);
	}
	if (field.repair) return repairCommand(doc, entry, field, coerced);
	if (field.menu) return editMenu(doc, entry, field, coerced === 'YES');
	if (field.pasteTarget) return require('./connection-fields').editPasteTarget(doc, entry, field, coerced);
	if (field.mapField) return editMap(doc, entry, field, coerced, addChild);
	if (field.symbolConfig) return editSymbol(doc, field, coerced, { fontSpec, addChild, setKeyed });
	if (field.layout) return editLayoutField(doc, entry, field, coerced);
	if (field.gesture) return editGesture(doc, entry, field, coerced, addChild);
	if (field.newSlot) return addCellSlot(doc, entry, field, coerced);
	if (field.listStyle) return editListStyle(doc, entry, coerced, addChild);
	if (field.configurationMode) return editConfigurationMode(doc, el, coerced, addChild);
	if (field.keyCommand) return editKeyCommand(doc, entry, field, coerced);
	if (field.showAlternate) return coerced === 'YES' ? xml.setAttr(doc.xml, field.source, 'id', idFactory(doc)()) : [];
	if (field.alternate) {
		const item = field.source ?? el;
		if (field.modifierBit) return editAlternateModifier(doc, field.source ? entry : entry.parent, item, field.modifierBit, coerced);
		if (field.attr === 'actionName' && (!require('./codeconn').validSelector(coerced) || coerced.split(':').length > 3)) {
			throw new Error('Enter a selector such as copy: with up to two arguments.');
		}
		return editControlString(doc, item, field, coerced);
	}
	if (field.id === 'localizationMode') {
		if (!coerced) throw new Error('Choose how to localize this command.');
		return ['localization', 'mirroring'].flatMap(key => {
			if (byKey(el, key) || ![undefined, 'YES', 'NO'].includes(attr(el, key))) {
				throw new Error('This command has unrecognized localization flags.');
			}
			const disabled = coerced === 'never' || (key === 'mirroring' && coerced === 'withoutMirroring');
			return disabled ? xml.setAttr(doc.xml, el, key, 'NO') : xml.removeAttr(doc.xml, el, key);
		});
	}
	if (field.viewSlot) return addViewSlot(doc, entry, field, coerced);
	if (field.buttonGroup) return addButtons(doc, entry, field.buttonGroup, Number(coerced));
	if (field.itemGroup) return appendItems(doc, entry, field.itemGroup, Number(coerced)).edits;
	if (field.newKeyedButton) {
		if (!coerced) return [];
		return addChild(doc, el, { name: 'barButtonItem', attrs: [
			['key', field.newKeyedButton], ['title', coerced], ['id', idFactory(doc)()],
		] });
	}
	const holder = holderOf(el, field);
	if (field.under === 'traits' || field.under === 'isElement' || field.under === 'accessibilityConfiguration') {
		const configuration = checkedAccessibility(el, field);
		if (field.under === 'traits') return editTrait(doc, entry, configuration, holder, field.attr, coerced, addChild);
	}
	if (field.positionMode) return editPositionMode(doc, el, holder, field, coerced);
	if (field.customAppearance) return coerced === 'YES' ? addHolder(doc, el, field) : clearAppearance(doc, holder);
	if (field.strategies) return editStrategy(doc, el, holder, field, coerced);
	if (field.id === 'toolTip' || field.id === 'propertyListString') return editControlString(doc, holder, field, coerced);
	if (field.under === 'textInputTraits' && field.type === 'enum') {
		if (holder && byKey(holder, field.attr)) throw new Error('This input trait contains another object.');
		coerced = encodedInput(field.id, coerced);
	}
	if (field.webMask) return editWebMask(doc, el, holder, field, coerced, { addChild, pathParent });
	if (field.textKey || field.run) return richText.editTextField(doc, el, holder, field, coerced, {
		addChild, addHolder, editString, propertyElement, setKeyed, readFont, fontSpec, unchanged,
	});
	if (field.segmentCount) return editSegments(doc, el, Number(coerced));
	if (field.cellContent) return editCellSize(doc, entry, field, coerced, editSize);
	if (field.sizeMode || field.under === 'customSize' || field.under === 'estimatedItemSize') return editSize(doc, el, field, coerced);
	if (field.split) return editSplit(doc, entry, field, coerced);
	if (field.contentSize || field.contentAxis) return editPreferredContentSize(doc, el, field, coerced);
	if (field.simulatedMode || field.under === 'freeformSize') return editSimulatedSize(doc, entry, field, coerced);
	if (field.simulatedBar) return editSimulatedBar(doc, el, field.simulatedBar, coerced, addChild);
	if (field.under === 'contentStretch') return editStretch(doc, el, holder, field.attr, coerced, addChild);
	if (field.fontWeight) {
		const type = coerced === 'bold' ? 'boldSystem' : 'system';
		const weight = !coerced || coerced === 'regular' || coerced === 'bold' ? xml.removeAttr(doc.xml, holder, 'weight') : xml.setAttr(doc.xml, holder, 'weight', coerced);
		return [...xml.setAttr(doc.xml, holder, 'type', type), ...weight];
	}
	if (field.list) return editStrings(doc, el, field.list, coerced);
	if (field.under === 'blurEffect' || field.under === 'vibrancyEffect') return editEffect(doc, el, field, coerced);
	if (field.type === 'color' || field.type === 'font' || field.type === 'insets') {
		if (holder && field.path?.[0][0].endsWith('Appearance')) checkBarValue(doc, holder, field);
		if (holder && field.type === 'insets') {
			const previous = insetNode(holder, field);
			return setKeyed(doc, holder, previous ? attr(previous, 'key') : field.key, insetSpec(field, coerced, previous));
		}
		const { spec, edits } = propertyElement(doc, field, coerced);
		if (holder) return [...edits, ...setKeyed(doc, holder, field.key, spec)];
		return spec ? [...edits, ...addHolder(doc, el, field, undefined, [spec])] : [];
	}
	const string = actualString(holder, field);
	if (string) return editString(doc, string, coerced);
	if (field.childText) {
		if (attr(holder, field.childText) !== undefined) return xml.setAttr(doc.xml, holder, field.childText, coerced);
		if (byKey(holder, field.childText)) throw new Error('This text contains other objects.');
		return addChild(doc, holder, { name: 'string', attrs: [['key', field.childText]], text: coerced });
	}
	const clear = field.omitDefault && (field.type === 'bool' ? coerced === 'YES' : coerced) === field.def ||
		!field.additional && (field.type === 'string' || field.type === 'enum') && coerced === '';
	if (field.imageEdit || (imageField(field) && !field.additional && field.type === 'string')) {
		const pair = pairedIndicator(doc, holder, field, coerced);
		if (pair) return pair;
		const edits = editImage(doc, holder, field, coerced, spec => holder ? addChild(doc, holder, spec) : addHolder(doc, el, field, undefined, [spec]));
		if (edits) return edits;
	}
	if (!holder) {
		return clear ? [] : addHolder(doc, el, field, coerced);
	}
	if (clear) {
		if (holder.name === 'segment' && field.attr === 'title') return xml.setAttr(doc.xml, holder, 'title', '');
		const left = holder.attrs.filter(a => a.n !== field.attr && a.n !== 'key');
		if ((field.date || field.under === 'locale' || field.under === 'isElement' || field.under === 'accessibilityConfiguration') && left.length === 0 && holder.kids.length === 0) {
			return xml.removeElement(doc.xml, holder);
		}
		return xml.removeAttr(doc.xml, holder, field.attr);
	}
	return xml.setAttr(doc.xml, holder, field.attr, coerced);
}

function checkReference(entry, field, value) {
	const nodes = xml.elements(entry.el).filter(node => attr(node, 'key') === field.attr);
	if (nodes.length && (nodes.length !== 1 || nodes[0] !== actualString(entry.el, field))) {
		throw new Error('This reference property has an ambiguous value.');
	}
	if (value === '') return;
	if (['storyboardName', 'referencedIdentifier', 'bundleIdentifier', 'storyboardIdentifier'].includes(field.id) &&
		(value.trim() !== value || /[\r\n\t]/.test(value))) throw new Error(`Check the spacing in ${field.label}.`);
	if (field.id === 'storyboardName' && (/[/\\:]/.test(value) || value === '.' || value === '..')) {
		throw new Error('Enter a storyboard name without a path.');
	}
	if (field.id === 'bundleIdentifier' && !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/.test(value)) {
		throw new Error('Enter a bundle identifier such as com.example.Shop.');
	}
}

function checkRelated(doc, entry, field, value, coerced) {
	if (field.id === 'menuIdentifier') checkMenuIdentifier(entry, coerced);
	if (field.id === 'externalIdentifier') checkExternalKey(doc, entry, coerced);
	if (field.layoutField || entry.tag === 'collectionViewFlowLayout' || entry.tag === 'collectionViewFullScreenLayout' || entry.tag === 'collectionViewLayout') {
		checkLayoutField(doc, entry, field, coerced);
	}
	if (entry.reference) checkReference(entry, field, coerced);
	if (field.id === 'storyboardIdentifier' && coerced && doc.scenes.some(({ controller }) =>
		controller && controller !== entry && (entry.reference || controller.reference) && stringProperty(controller, field.id) === coerced)) {
		throw new Error('Another scene already uses that Storyboard ID.');
	}
	if (field.additional && typeof coerced === 'string' && referenceValue(doc, coerced)) throw new Error('A scalar property cannot be an object reference.');
	if (field.id === 'customizationIdentifier' && ['navigationItem', 'barButtonItemGroup'].includes(entry.tag)) {
		const values = xml.elements(entry.el).filter(node => attr(node, 'key') === field.attr);
		if (values.length && (values.length !== 1 || values[0] !== actualString(entry.el, field) || values[0].attrs.length !== 1)) {
			throw new Error('The customization identifier contains other objects or additional metadata.');
		}
		if (coerced) {
			for (const item of doc.objects.values()) {
				if (item === entry || item.tag !== entry.tag || (entry.tag === 'barButtonItemGroup' && item.parent !== entry.parent)) continue;
				if (stringProperty(item, field.attr) === coerced) {
					throw new Error('Another item already uses that customization identifier.');
				}
			}
		}
	}
	if (field.type === 'insets' && (entry.tag === 'barButtonItem' || entry.tag === 'tabBarItem') && attr(entry.el, field.key) !== undefined) {
		throw new Error('These bar item insets have an ambiguous representation.');
	}
	if (entry.tag === 'button' && field.id.startsWith('configuration')) {
		if (doc.duplicates?.includes(entry.id)) throw new Error('The button identifier is ambiguous.');
		if (!field.configurationMode) {
			const config = configurationOf(entry.el);
			if (config && (field.under === 'configurationBackground' || field.id.startsWith('configurationBackground'))) configurationOf(config, true);
		}
	}
	if (coerced && ['barButtonItem', 'tabBarItem'].includes(entry.tag)) {
		if (field.id === 'systemItem' && (attr(entry.el, 'customView') !== undefined || byKey(entry.el, 'customView'))) {
			throw new Error('Remove the custom view before choosing a System Item.');
		}
		// IB accepts the XML for a system item with a title or an image, then ignores the custom value.
		if (field.id === 'systemItem' && (textValue(entry.el, doc.text, 'title') || imageValue(entry.el))) {
			throw new Error('Clear Title and Image before choosing a System Item.');
		}
		if (['title', 'image'].includes(field.attr) && attr(entry.el, 'systemItem')) {
			throw new Error('Clear System Item before choosing a custom title or image.');
		}
	}
	if (field.id === 'reuseIdentifier' && (entry.el.parent?.name === 'prototypes' || (entry.el.parent?.name === 'cells' && entry.parent?.tag === 'collectionView') ||
		(entry.tag === 'collectionReusableView' && entry.parent?.tag === 'collectionView'))) {
		if (!value.trim()) throw new Error('A prototype must have a reuse identifier.');
		if (entry.parent?.children.some(sibling => sibling !== entry && sibling.tag === entry.tag && attr(sibling.el, 'reuseIdentifier') === value)) {
			throw new Error('Another prototype already has this reuse identifier.');
		}
	}
	if (field.id === 'selectedSegmentIndex' && value >= segments(entry.el).length) throw new Error('This segment does not exist.');
	if (entry.tag === 'clLocationButton' && (field.id === 'label' || field.id === 'icon') && (!coerced || coerced === 'none')) {
		const other = attr(entry.el, field.id === 'label' ? 'icon' : 'label');
		if (!other || other === 'none') throw new Error('A location button needs an icon or a label.');
	}
	if (field.id === 'selectedScopeButtonIndex') {
		const scopes = child(entry.el, 'scopeButtonTitles');
		if (!scopes || value >= xml.childrenNamed(scopes, 'string').length) throw new Error('This scope does not exist.');
	}
	if (entry.tag === 'textView' && value === true) {
		if (field.under === 'dataDetectorTypes' && attr(entry.el, 'editable') !== 'NO') throw new Error('Turn off Editable before enabling data detection.');
		if (field.id === 'editable' && keyed(entry.el, 'dataDetectorTypes')?.attrs.some(a => a.v === 'YES')) throw new Error('Turn off data detection before enabling Editable.');
	}
	if (field.id === 'minuteInterval' && 60 % value !== 0) throw new Error('The minute interval must divide evenly into an hour.');
	if (field.id === 'localeIdentifier' && value && !/^[a-zA-Z0-9][a-zA-Z0-9_@=.-]{0,127}$/.test(value)) throw new Error('The locale identifier is invalid.');
	if (entry.tag === 'pageViewController' && ['transitionStyle', 'doubleSided', 'spineLocation'].includes(field.id)) {
		const get = key => key === field.id ? coerced : attr(entry.el, key);
		if (get('transitionStyle') === 'scroll' && (get('doubleSided') === 'YES' || !['', 'none', undefined].includes(get('spineLocation')))) {
			throw new Error('Scrolling pages must be single-sided and have no spine.');
		}
		if (get('spineLocation') === 'mid' && get('doubleSided') !== 'YES') throw new Error('A middle spine requires double-sided pages.');
	}
	if (field.date && coerced) {
		const date = key => {
			const element = keyed(entry.el, key);
			return field.id === key ? Number(coerced) : element ? Number(attr(element, 'timeIntervalSinceReferenceDate')) : undefined;
		};
		if (date('minimumDate') > date('maximumDate')) throw new Error('The minimum date must be before the maximum date.');
		if (field.id === 'date' && (date('date') < date('minimumDate') || date('date') > date('maximumDate'))) throw new Error('The date is outside the selected range.');
	}
}

// Like the controls themselves, keep their value in bounds when the user narrows a range.
function rangeEdits(doc, entry, field, value) {
	const key = field.id;
	const read = (name, fallback) => key === name ? value : Number(attr(entry.el, name) ?? fallback);
	const clamp = (name, min, max) => {
		const current = read(name, 0);
		const limited = Math.max(min, Math.min(max, current));
		if (limited === current) return [];
		if (key === name) throw new Error(`${field.label} must be between ${min} and ${max}.`);
		return xml.setAttr(doc.xml, entry.el, name, ibNumber(limited));
	};
	if (key === 'minimumZoomScale' || key === 'maximumZoomScale') {
		if (read('minimumZoomScale', 1) > read('maximumZoomScale', 1)) throw new Error('Minimum zoom cannot exceed maximum zoom.');
	}
	if (entry.tag === 'splitViewController' && /^(minimum|maximum)(Primary|Supplementary)ColumnWidth$/.test(key)) {
		const width = key.slice(7);
		if (read('minimum' + width, 0) > read('maximum' + width, Infinity)) throw new Error('Minimum column width cannot exceed maximum width.');
	}
	if ((key === 'minimumNumberOfTouches' || key === 'maximumNumberOfTouches') && read('minimumNumberOfTouches', 1) > read('maximumNumberOfTouches', Infinity)) {
		throw new Error('Minimum touches cannot exceed maximum touches.');
	}
	if ((key === 'minimumPrimaryColumnWidth' || key === 'maximumPrimaryColumnWidth') && read('minimumPrimaryColumnWidth', 0) > read('maximumPrimaryColumnWidth', Infinity)) {
		throw new Error('Minimum column width cannot exceed maximum width.');
	}
	if (entry.tag === 'pageControl' && (key === 'numberOfPages' || key === 'currentPage')) {
		return clamp('currentPage', 0, Math.max(0, read('numberOfPages', 0) - 1));
	}
	const slider = entry.tag === 'slider';
	if (slider || entry.tag === 'stepper') {
		const low = slider ? 'minValue' : 'minimumValue';
		const high = slider ? 'maxValue' : 'maximumValue';
		if (![low, high, 'value'].includes(key)) return [];
		const min = read(low, 0);
		const max = read(high, slider ? 1 : 100);
		if (min > max) throw new Error('The minimum cannot exceed the maximum.');
		return clamp('value', min, max);
	}
	return [];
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
	if (field.id === 'autoshrink' || field.limitMode) return editAutoshrink(doc, entry.el, field, coerce(field, value));
	if (field.id === 'passwordRules') return editPasswordRules(doc, holderOf(entry.el, field), coerce(field, value), addChild);
	if (doc.platform === 'tvos' && entry.tag === 'textView' && field.id === 'editable' && value === true) {
		throw new Error('Text views must be read-only on tvOS.');
	}
	if (unchanged(value, readField(doc, entry, field))) return [];
	const coerced = field.id === 'spineLocation' && value === '' && attr(entry.el, 'transitionStyle') === 'scroll' ? 'none' : coerce(field, value);
	checkRelated(doc, entry, field, value, coerced);
	const edits = editsFor(doc, entry, field, coerced);
	if (edits.length && !field.additional && (field.imageEdit || (field.type === 'string' && imageField(field)) ||
		(field.attr === 'symbolScale' && field.source?.name === 'imageReference'))) {
		edits.push(...ensureSymbolResource(doc, holderOf(entry.el, field), field, coerced));
	}
	edits.push(...rangeEdits(doc, entry, field, value));
	if (entry.tag === 'pageViewController' && field.id === 'transitionStyle' && value === 'scroll' && !attr(entry.el, 'spineLocation')) {
		// IB infers a middle spine even for scrolling pages when the attribute is missing.
		edits.push(...xml.setAttr(doc.xml, entry.el, 'spineLocation', 'none'));
	}
	if (field.source?.name === 'segment' && (field.attr === 'title' || field.attr === 'image') && coerced) {
		const other = field.attr === 'title' ? 'image' : 'title';
		const old = byKey(field.source, other);
		if (old) {
			const allowed = old.name === 'string' ? ['key'] : ['key', 'catalog', 'image', 'symbolScale'];
			if (!['string', 'imageReference'].includes(old.name) || old.attrs.some(a => !allowed.includes(a.n)) || old.kids.some(kid => kid.t !== 't')) throw new Error('The segment contains another object.');
			edits.push({ start: old.s, end: old.e, text: '' });
		}
		// The IB compiler reads every segment title as NSString, even for image-only segments.
		// A missing title survives --write but makes --compile fail with an NSNull cast.
		edits.push(...(other === 'title' ? xml.setAttr(doc.xml, field.source, other, '') : xml.removeAttr(doc.xml, field.source, other)));
	} else if (field.source?.name === 'segment' && field.attr === 'image' && !field.imageEdit && attr(field.source, 'title') === undefined && !byKey(field.source, 'title')) {
		edits.push(...xml.setAttr(doc.xml, field.source, 'title', ''));
	}
	if (field.date && field.id === 'date') {
		edits.push(...(coerced ? xml.setAttr(doc.xml, entry.el, 'useCurrentDate', 'NO') : xml.removeAttr(doc.xml, entry.el, 'useCurrentDate')));
	}
	return edits;
}

module.exports = { colorSpecOf: colorSpec, coerceColor, fieldsOf, findField, readField, readColor, readFont, imageValue, textValue, textRuns, setField, coerce, DEFAULT_YES, FONT_STYLES, holderOf, propertyElement, setKeyed, editsFor, unchanged, addChild };
