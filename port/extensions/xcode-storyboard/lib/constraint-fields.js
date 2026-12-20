'use strict';
// Additional inspector fields for existing constraints. Keep the installation view, constraint id and
// size-class masks in place. The webview never supplies an XML attribute name or a trusted reference.
const xml = require('./xml');
const { nameOf } = require('./outline');
const { ibNumber } = require('./format');

const SIZE = ['width', 'height'];
const HORIZONTAL = ['leading', 'trailing', 'left', 'right', 'centerX'];
const VERTICAL = ['top', 'bottom', 'centerY'];
const GUIDE = [...SIZE, ...HORIZONTAL, ...VERTICAL];
const VIEW = [...GUIDE, 'firstBaseline', 'baseline', 'leadingMargin', 'trailingMargin', 'leftMargin', 'rightMargin',
	'topMargin', 'bottomMargin', 'centerXWithinMargins', 'centerYWithinMargins'];
const LEGACY = ['top', 'bottom', 'height'];
const X = new Set([...HORIZONTAL, 'leadingMargin', 'trailingMargin', 'leftMargin', 'rightMargin', 'centerXWithinMargins']);
const ABSOLUTE = new Set(['left', 'right', 'leftMargin', 'rightMargin']);
const DIRECTIONAL = new Set(['leading', 'trailing', 'leadingMargin', 'trailingMargin']);
const INVERSE = new Map([['equal', 'equal'], ['lessThanOrEqual', 'greaterThanOrEqual'], ['greaterThanOrEqual', 'lessThanOrEqual']]);
const validId = id => typeof id === 'string' && /^[\w.-]{1,128}$/.test(id);

function attributes(entry) {
	if (entry.tag === 'viewControllerLayoutGuide') return LEGACY;
	return entry.kind === 'guide' ? GUIDE : VIEW;
}

function compatible(first, a, second, b, factor) {
	if (!attributes(first).includes(a)) return false;
	if (!second) return SIZE.includes(a) && (b === undefined || b === 'notAnAttribute');
	if (!attributes(second).includes(b)) return false;
	if (SIZE.includes(a) || SIZE.includes(b)) return SIZE.includes(a) && SIZE.includes(b) && (first !== second || a !== b);
	if (first === second || factor !== 1 || X.has(a) !== X.has(b)) return false;
	return !(DIRECTIONAL.has(a) && ABSOLUTE.has(b)) && !(ABSOLUTE.has(a) && DIRECTIONAL.has(b));
}

// The model retains only one element per id. Detect collisions once per immutable document, including
// collisions between a view and a constraint or connection, before offering either one for editing.
const indexes = new WeakMap();
function ambiguousIds(doc) {
	if (indexes.has(doc)) return indexes.get(doc);
	const ids = new Set(doc.duplicates);
	const pending = doc.topLevel.slice();
	for (const scene of doc.scenes) {
		for (const object of scene.objects) pending.push(object);
	}
	while (pending.length) {
		const entry = pending.pop();
		for (const kid of entry.children) pending.push(kid);
		for (const c of entry.constraints) {
			if (c.id && (doc.constraints.get(c.id) !== c || doc.objects.has(c.id) || doc.connections.has(c.id))) ids.add(c.id);
		}
		if (doc.connections.has(entry.id)) ids.add(entry.id);
	}
	indexes.set(doc, ids);
	return ids;
}

function scope(doc, owner, ambiguous) {
	const entries = new Map();
	const pending = [owner];
	// Older storyboards store the top and bottom guides on the controller, next to its root view.
	if (owner.parent?.kind === 'controller' && xml.attr(owner.el, 'key') === 'view') {
		for (const sibling of owner.parent.children) {
			if (sibling.tag === 'viewControllerLayoutGuide') pending.push(sibling);
		}
	}
	while (pending.length) {
		const entry = pending.pop();
		if (!validId(entry.id) || ambiguous.has(entry.id) || doc.objects.get(entry.id) !== entry) continue;
		entries.set(entry.id, entry);
		if (entry.kind !== 'view') continue;
		for (const kid of entry.children) {
			// Prototype cells and other archived objects can have a frame without belonging to this view tree.
			const content = (entry.tag === 'tableViewCell' || entry.tag === 'collectionViewCell' || entry.tag === 'collectionViewFullScreenCell') && xml.attr(kid.el, 'key') === 'contentView';
			if (kid.kind === 'guide' || (kid.kind === 'view' && (kid.el.parent.name === 'subviews' || content))) pending.push(kid);
		}
	}
	return entries;
}

function choice(entry) {
	const name = nameOf(entry);
	return { value: entry.id, label: (typeof name === 'string' ? name.slice(0, 120) : 'Object') + ' (' + entry.id + ')' };
}

function attributeChoice(value) {
	const label = value === 'baseline' ? 'Last Baseline' : value.replace(/[A-Z]/g, ' $&').replace(/^./, s => s.toUpperCase());
	return { value, label };
}

// Only invert equations with known semantics. In particular, never turn a symbolic spacing or an
// unrecognized per-trait override into a numeric constant using the display model's zero fallback.
function equation(c) {
	if (!INVERSE.has(c.relation) || c.multiplier.length > 80 || !/^\d+(?:\.\d+)?(?::\d+(?:\.\d+)?)?$/.test(c.multiplier)) return;
	const [left, right = '1'] = c.multiplier.split(':');
	const factor = Number(left) / Number(right);
	if (!(factor > 0 && Number.isFinite(factor) && Number.isFinite(1 / factor))) return;
	if (xml.elements(c.el).some(child => child.name !== 'variation') || xml.attr(c.el, 'symbolic') === 'YES') return;
	const constants = [];
	for (const el of [c.el, ...c.variations.map(v => v.el)]) {
		if (el !== c.el && (xml.elements(el).length || el.attrs.some(a => !['key', 'constant', 'priority', 'isActive'].includes(a.n)))) return;
		const raw = xml.attr(el, 'constant');
		if (raw === undefined) continue;
		if (raw.length > 80 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) return;
		const value = Number(raw);
		if (!Number.isFinite(value / factor) || (value !== 0 && value / factor === 0)) return;
		if (value !== 0) constants.push({ el, value: ibNumber(-value / factor) });
	}
	return { factor, constants, reciprocal: left === '1' ? right : right + ':' + left };
}

function constraintFields(doc, id) {
	const c = doc.constraints.get(id);
	if (!c || !validId(id) || !doc.supported || c.owner.kind !== 'view') return [];
	const ambiguous = ambiguousIds(doc);
	if (ambiguous.has(id) || ambiguous.has(c.owner.id) || doc.objects.get(c.owner.id) !== c.owner) return [];
	const fields = [{ id: 'identifier', label: 'Identifier', type: 'string', value: xml.attr(c.el, 'identifier') ?? '' }];
	const eq = equation(c);
	if (!eq) return fields;
	const entries = scope(doc, c.owner, ambiguous);
	const first = entries.get(c.first ?? c.owner.id);
	const second = entries.get(c.second);
	const a = c.firstAttribute;
	const b = c.secondAttribute;
	if (!first || (c.second !== undefined && !second) || !compatible(first, a, second, b, eq.factor)) return fields;
	const list = (id, label, value, choices) => fields.push({ id, label, type: 'enum', value, choices, values: choices.map(option => option.value) });
	const items = [...entries.values()];
	list('firstItem', 'First Item', first.id, items.filter(item => compatible(item, a, second, b, eq.factor)).map(choice));
	list('firstAttribute', 'First Attribute', a, attributes(first).filter(key => compatible(first, key, second, b, eq.factor)).map(attributeChoice));
	if (second) {
		list('secondItem', 'Second Item', second.id, items.filter(item => compatible(first, a, item, b, eq.factor)).map(choice));
		list('secondAttribute', 'Second Attribute', b, attributes(second).filter(key => compatible(first, a, second, key, eq.factor)).map(attributeChoice));
		fields.push({ id: 'swapItems', label: 'Swap Items', type: 'bool', value: false });
	}
	fields.push({ id: 'placeholder', label: 'Remove at Build Time', type: 'bool', value: xml.attr(c.el, 'placeholder') === 'YES' });
	return fields;
}

function swap(doc, c) {
	// A >= mB + k becomes B <= (1/m)A - k/m. A missing first item denotes the installation view.
	const eq = equation(c);
	const edits = [];
	const set = (key, value) => edits.push(...xml.setAttr(doc.xml, c.el, key, value));
	if (c.second !== (c.first ?? c.owner.id)) {
		set('firstItem', c.second);
		set('secondItem', c.first ?? c.owner.id);
	}
	set('firstAttribute', c.secondAttribute);
	set('secondAttribute', c.firstAttribute);
	if (c.relation !== 'equal') set('relation', INVERSE.get(c.relation));
	if (eq.factor !== 1) set('multiplier', eq.reciprocal);
	for (const { el, value } of eq.constants) edits.push(...xml.setAttr(doc.xml, el, 'constant', value));
	return edits;
}

function setConstraintField(doc, id, field, value) {
	const spec = constraintFields(doc, id).find(item => item.id === field);
	if (!spec) throw new Error('This constraint property is unavailable.');
	const c = doc.constraints.get(id);
	if (field === 'swapItems') {
		if (value !== true) throw new Error('Choose Swap Items to invert this constraint.');
		return swap(doc, c);
	}
	if (field === 'identifier') {
		if (typeof value !== 'string' || value.length > 256 || /[\x00-\x1f\x7f\ud800-\udfff\ufffe\uffff]/u.test(value)) {
			throw new Error('Use a constraint identifier of up to 256 printable characters.');
		}
	} else if (field === 'placeholder') {
		if (typeof value !== 'boolean') throw new Error('Remove at Build Time is on or off.');
	} else if (!spec.values.includes(value)) {
		throw new Error('Select a compatible item and attribute in this view hierarchy.');
	}
	if (value === spec.value) return [];
	if (value === '' || value === false) return xml.removeAttr(doc.xml, c.el, field);
	return xml.setAttr(doc.xml, c.el, field, value === true ? 'YES' : value);
}

module.exports = { ambiguousIds, constraintScope: scope, constraintFields, setConstraintField };
