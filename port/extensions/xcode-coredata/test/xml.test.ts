import { expect, test } from 'bun:test';
import { Changes, applyEdits, escapeAttr, parse, render } from '../lib/xml.js';

const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<model a="1">
    <entity name="A" b="x &amp; y">
        <attribute name="p"/>
        <attribute name="q"/>
    </entity>
    <elements/>
</model>`;

test('offsets point at the source text', () => {
	const d = parse(doc);
	const entity = d.root.children[0];
	expect(doc.slice(entity.start, entity.openEnd)).toBe('<entity name="A" b="x &amp; y">');
	expect(entity.attrMap.get('b').value).toBe('x & y');
	expect(doc.slice(entity.closeStart, entity.end)).toBe('</entity>');
	expect(d.root.children[1].selfClosing).toBe(true);
});

test('malformed input throws an Error and never hangs', () => {
	const bad = ['', '<a', '<a b=c/>', '<a><b></a>', '<a b="1" b="2"/>', '<!DOCTYPE a [<!ENTITY x "y">]><a/>', '<a/><b/>', '<a b="<"/>', '<a x="&#0;"/>'];
	for (const text of bad) {
		expect(() => parse(text)).toThrow();
	}
	expect(() => parse('<a>'.repeat(200))).toThrow();
});

test('every truncation and byte change ends in a result or an Error', () => {
	let seed = 7;
	const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
	for (let cut = 0; cut < doc.length; cut++) {
		try {
			parse(doc.slice(0, cut));
		} catch (error) {
			expect(error).toBeInstanceOf(Error);
		}
	}
	const chars = '<>"\'&/=! ?-[]\n';
	for (let i = 0; i < 3000; i++) {
		const at = Math.floor(rand() * doc.length);
		const mutated = doc.slice(0, at) + chars[Math.floor(rand() * chars.length)] + doc.slice(at + 1);
		try {
			parse(mutated);
		} catch (error) {
			expect(error).toBeInstanceOf(Error);
		}
	}
});

test('a no-op change set is an empty edit list', () => {
	const d = parse(doc);
	const changes = new Changes(d);
	changes.setAttr(d.root, 'a', '1');
	expect(changes.toEdits()).toEqual([]);
});

test('setting an attribute rewrites only that attribute', () => {
	const d = parse(doc);
	const changes = new Changes(d);
	changes.setAttr(d.root.children[0], 'b', 'a<"b"\n');
	expect(applyEdits(doc, changes.toEdits())).toBe(doc.replace('b="x &amp; y"', 'b="a&lt;&quot;b&quot;&#10;"'));
});

test('a new attribute follows the writer order', () => {
	const d = parse('<m><e name="A" c="3"/></m>');
	const changes = new Changes(d, { order: () => ['name', 'b', 'c', 'd'] });
	changes.setAttr(d.root.children[0], 'b', '2');
	changes.setAttr(d.root.children[0], 'd', '4');
	expect(applyEdits(d.text, changes.toEdits())).toBe('<m><e name="A" b="2" c="3" d="4"/></m>');
});

test('removing an attribute takes its leading space', () => {
	const d = parse('<m><e name="A" c="3"/></m>');
	const changes = new Changes(d);
	changes.setAttr(d.root.children[0], 'c', undefined);
	expect(applyEdits(d.text, changes.toEdits())).toBe('<m><e name="A"/></m>');
});

test('inserting a child by rank keeps the layout', () => {
	const d = parse(doc);
	const rank = (_p: string, name: string) => ({ attribute: 0, relationship: 1 })[name] ?? 5;
	const changes = new Changes(d, { rank });
	changes.insert(d.root.children[0], 'relationship', '<relationship name="r"/>');
	changes.insert(d.root.children[0], 'attribute', '<attribute name="n"/>');
	expect(applyEdits(doc, changes.toEdits())).toBe(doc.replace('    </entity>', '        <attribute name="n"/>\n        <relationship name="r"/>\n    </entity>').replace('        <attribute name="n"/>\n        <relationship name="r"/>\n    </entity>', '        <attribute name="n"/>\n        <relationship name="r"/>\n    </entity>'));
});

test('a child goes before the first one of a higher rank', () => {
	const d = parse('<m>\n    <b/>\n    <elements/>\n</m>');
	const rank = (_p: string, name: string) => ({ b: 0, c: 1, elements: 9 })[name] ?? 5;
	const changes = new Changes(d, { rank });
	changes.insert(d.root, 'c', '<c/>');
	expect(applyEdits(d.text, changes.toEdits())).toBe('<m>\n    <b/>\n    <c/>\n    <elements/>\n</m>');
});

test('the first child opens a self-closing element', () => {
	const d = parse(doc);
	const changes = new Changes(d);
	changes.insert(d.root.children[1], 'element', '<element name="A"/>');
	expect(applyEdits(doc, changes.toEdits())).toBe(doc.replace('<elements/>', '<elements>\n        <element name="A"/>\n    </elements>'));
});

test('removing an element removes its line, and the last child closes the parent', () => {
	const d = parse(doc);
	const changes = new Changes(d);
	changes.remove(d.root.children[0].children[0]);
	expect(applyEdits(doc, changes.toEdits())).toBe(doc.replace('        <attribute name="p"/>\n', ''));
	const open = parse('<m>\n    <e>\n        <a/>\n    </e>\n</m>');
	const second = new Changes(open);
	second.remove(open.root.children[0].children[0]);
	expect(applyEdits(open.text, second.toEdits())).toBe('<m>\n    <e/>\n</m>');
});

test('render writes one element per line with four spaces', () => {
	expect(render({ name: 'e', attrs: [['name', 'A'], ['x', undefined]], children: [{ name: 'a', attrs: [['k', '"']] }] })).toBe('<e name="A">\n    <a k="&quot;"/>\n</e>');
	expect(escapeAttr('a\tb')).toBe('a&#9;b');
});

test('CRLF files keep their line breaks', () => {
	const text = '<m>\r\n    <b/>\r\n</m>';
	const d = parse(text);
	const changes = new Changes(d);
	changes.insert(d.root, 'c', '<c/>');
	expect(applyEdits(text, changes.toEdits())).toBe('<m>\r\n    <b/>\r\n    <c/>\r\n</m>');
});
