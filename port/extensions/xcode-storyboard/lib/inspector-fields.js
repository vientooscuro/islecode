'use strict';
// Fields whose shape comes from the selected object. The page only sees an id. Every edit looks it up again on
// the current object, so removing a segment or renaming an attribute cannot redirect an outstanding edit.
const { createHash } = require('node:crypto');
const xml = require('./xml');
const { isId } = require('./format');
const { classOf, SIZE_FIELDS } = require('./schema');

const { attr, child, childrenNamed } = xml;
const MAX_REPEATED = 256;

function segments(el) {
	const holder = child(el, 'segments');
	return holder ? childrenNamed(holder, 'segment') : [];
}

function segmentFields(source, index) {
	const field = (name, label, type, extra) => ({
		id: 'segment' + index + name[0].toUpperCase() + name.slice(1), label, type, source, attr: name, ...extra,
	});
	return { section: 'Segment ' + (index + 1), fields: [
		field('title', 'Title', 'string'),
		field('image', 'Image', 'string'),
		field('enabled', 'Enabled', 'bool'),
		field('width', 'Width', 'number', { def: 0, min: 0 }),
		field('offsetX', 'Offset X', 'number', { under: 'contentOffset', attr: 'width', def: 0 }),
		field('offsetY', 'Offset Y', 'number', { under: 'contentOffset', attr: 'height', def: 0 }),
	] };
}

function editSegments(doc, el, count) {
	const holder = child(el, 'segments');
	const current = segments(el);
	if (count === current.length) return [];
	if (current.length > MAX_REPEATED) throw new Error('Too many segments to resize this control.');
	if (count < current.length) {
		const removed = current.slice(count);
		if (removed.some(item => attr(item, 'id') !== undefined || xml.elements(item).some(kid => attr(kid, 'id') !== undefined))) {
			throw new Error('Cannot remove a segment that holds another object.');
		}
		const edits = removed.flatMap(item => xml.removeElement(doc.xml, item));
		if (Number(attr(el, 'selectedSegmentIndex')) >= count) edits.push(...xml.removeAttr(doc.xml, el, 'selectedSegmentIndex'));
		return edits;
	}
	const kids = Array.from({ length: count - current.length }, (_, i) => ({ name: 'segment', attrs: [['title', 'Segment ' + (current.length + i + 1)]] }));
	if (!holder) return xml.insertChild(doc.xml, el, { name: 'segments', kids });
	const indent = (xml.indentOf(doc.text, holder) ?? '') + '    ';
	const eol = xml.eolOf(doc.text);
	return xml.insertChild(doc.xml, holder, kids.map(spec => xml.render(spec, indent, eol)).join(eol));
}

// Additional scalar values that this IB version saved. Keep the object graph, designer metadata and raw runtime
// attributes out of this path. An existing reference can point to a missing object, hence the name and value checks.
const RESERVED = /^(?:id|key|ref|type|class|customClass|customModule|customModuleProvider|placeholderIdentifier|sceneMemberID|sceneID|selector|source|target|destination|property|eventType|action|relationship|kind|firstItem|secondItem|object|owner|view|controller|constraint|binding|delegate|dataSource|fixedFrame|misplaced|ambiguous|installed|userDefinedRuntimeAttributes|keyPath|prototype|constructor)$/i;
const REFERENCE = /(?:ID|Identifier|Reference|Ref|Outlet|Delegate|DataSource|Target|Destination|Selector|Item|Controller|Guide|Label|View|Cell|Constraint|Segue|Object|Connection|Binding|KeyPath|Class|Module|Provider|Action)$/;
const referenceValue = (doc, value) => isId(value) || doc.ids.has(value) || doc.connections.has(value) || doc.constraints.has(value);
const readable = name => name.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase());
const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const scalarType = value => value === 'YES' || value === 'NO' ? 'bool' : number.test(value) && Math.abs(Number(value)) <= 1e9 ? 'number' : /[\n\r]/.test(value) ? 'text' : 'string';
const forDisplay = (doc, name, value) => /^[A-Za-z][A-Za-z0-9_-]{0,95}$/.test(name) && !RESERVED.test(name) && !REFERENCE.test(name) && value.length <= 100000 && !referenceValue(doc, value);

function additionalFields(doc, entry, declared) {
	const fields = [];
	const known = new Set();
	for (const field of declared) {
		if (field.state || field.under || field.source) continue;
		const name = field.attr ?? field.key ?? field.childText;
		if (name) known.add(name);
	}
	const id = name => 'property' + createHash('sha256').update(JSON.stringify([entry.id, entry.tag, name])).digest('hex').slice(0, 24);
	for (const { n, v } of entry.el.attrs) {
		if (known.has(n) || !forDisplay(doc, n, v)) continue;
		fields.push({ id: id(n), label: readable(n), attr: n, type: scalarType(v), additional: true });
	}
	for (const node of entry.el.kids) {
		if (node.t !== 'e' || !['string', 'color', 'fontDescription', 'inset', 'directionalEdgeInsets'].includes(node.name) || attr(node, 'id') !== undefined) continue;
		const key = attr(node, 'key');
		if (!key || known.has(key) || !forDisplay(doc, key, '') || node.kids.some(kid => kid.t !== 't')) continue;
		const field = { id: id(node.name + ':' + key), label: readable(key), key, additional: true };
		if (node.name === 'string') {
			const content = xml.textOf(doc.xml, node);
			if (content.length > 100000 || referenceValue(doc, content)) continue;
			fields.push({ ...field, type: 'text', childText: key });
		} else if (node.name === 'color' || node.name === 'fontDescription') {
			fields.push({ ...field, type: node.name === 'color' ? 'color' : 'font' });
		} else {
			fields.push({ ...field, type: 'insets', tag: node.name });
		}
		known.add(key);
		if (fields.length >= 512) break;
	}
	return fields;
}

function fieldsOf(tag, doc, entry) {
	const cls = classOf(tag);
	const identity = cls?.identity ?? [];
	const sections = [...(cls?.sections ?? [])];
	if (!entry) return { identity, sections };
	if (entry.tag === 'segmentedControl') {
		const items = segments(entry.el);
		sections.splice(1, 0, ...items.slice(0, MAX_REPEATED).map(segmentFields));
	}
	if (entry.kind !== 'guide' && entry.kind !== 'placeholder') {
		const declared = [...identity, ...sections.flatMap(section => section.fields), ...SIZE_FIELDS];
		const actual = additionalFields(doc, entry, declared);
		if (actual.length) sections.push({ section: 'Additional Properties', fields: actual });
	}
	return { identity, sections };
}

module.exports = { fieldsOf, segments, editSegments, referenceValue };
