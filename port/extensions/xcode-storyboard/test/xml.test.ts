import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyEdits, attr, child, elements, insertChild, parse, removeAttr, removeElement, render, setAttr, XmlError } from '../lib/xml.js';

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');

test('parses with offsets, so every token can be sliced back out', () => {
	const text = fixture('Main.storyboard');
	const { root } = parse(text);
	expect(root.name).toBe('document');
	const label = findById(root, 'Ttl-lb-001');
	expect(text.slice(label.s, label.s + 6)).toBe('<label');
	expect(text.slice(label.cs, label.e)).toBe('</label>');
	const text1 = label.attrs.find((a: any) => a.n === 'text');
	expect(text.slice(text1.vs, text1.ve)).toBe('Hello, Storyboard');
	expect(attr(label, 'text')).toBe('Hello, Storyboard');
});

function findById(el: any, id: string): any {
	if (el.attrs?.some((a: any) => a.n === 'id' && a.v === id)) return el;
	for (const kid of el.kids ?? []) {
		const found = kid.t === 'e' ? findById(kid, id) : undefined;
		if (found) return found;
	}
}

test('inspector text respects single quotes and children stay inside inline containers', () => {
	const doc = parse("<view><subviews><label text='Old'/></subviews></view>");
	const parent = child(doc.root, 'subviews');
	const label = child(parent, 'label');
	const text = applyEdits(doc.text, [...setAttr(doc, label, 'text', "Today's"), ...insertChild(doc, parent, { name: 'button' }, 0)]);
	const views = elements(child(parse(text).root, 'subviews'));
	expect(views.map((view: any) => view.name)).toEqual(['button', 'label']);
	expect(attr(views[1], 'text')).toBe("Today's");
});

test('decodes entities and encodes what Interface Builder encodes', () => {
	const doc = parse('<a t="x &amp; &lt;y&gt; &quot;z&quot; &#10;&#x41; &apos;"/>');
	expect(attr(doc.root, 't')).toBe('x & <y> "z" \nA \'');
	const edits = setAttr(doc, doc.root, 't', 'a"b\n&<');
	expect(applyEdits(doc.text, edits)).toBe('<a t="a&quot;b&#10;&amp;&lt;"/>');
});

test('a no-edit round trip is the same text, and edits touch only their own range', () => {
	const text = fixture('Main.storyboard');
	expect(applyEdits(text, [])).toBe(text);
	const doc = parse(text);
	const label = findById(doc.root, 'Ttl-lb-001');
	const out = applyEdits(text, setAttr(doc, label, 'text', 'Bye'));
	expect(out.length).toBe(text.length - 'Hello, Storyboard'.length + 3);
	expect(out.replace('text="Bye"', 'text="Hello, Storyboard"')).toBe(text);
});

test('a new attribute goes before the id of a view and before sceneMemberID of a controller', () => {
	const doc = parse('<view contentMode="scaleToFill" id="a"/>');
	expect(applyEdits(doc.text, setAttr(doc, doc.root, 'userLabel', 'x'))).toBe('<view contentMode="scaleToFill" userLabel="x" id="a"/>');
	const c = parse('<viewController id="a" customClass="B" sceneMemberID="viewController">\n</viewController>');
	expect(applyEdits(c.text, setAttr(c, c.root, 'title', 'T'))).toBe('<viewController id="a" customClass="B" title="T" sceneMemberID="viewController">\n</viewController>');
	const plain = parse('<rect x="0.0" y="0.0"/>');
	expect(applyEdits(plain.text, setAttr(plain, plain.root, 'width', '5'))).toBe('<rect x="0.0" y="0.0" width="5"/>');
});

test('removes an attribute with its leading space', () => {
	const doc = parse('<a b="1" c="2" d="3"/>');
	expect(applyEdits(doc.text, removeAttr(doc, doc.root, 'c'))).toBe('<a b="1" d="3"/>');
	expect(removeAttr(doc, doc.root, 'zz')).toEqual([]);
});

test('inserts a child with the indent of the file, and opens a self-closing parent', () => {
	const doc = parse('<a>\n    <b>\n        <c/>\n    </b>\n    <d/>\n</a>');
	const b = child(doc.root, 'b');
	expect(applyEdits(doc.text, insertChild(doc, b, { name: 'e', attrs: [['k', 'v']] }))).toBe('<a>\n    <b>\n        <c/>\n        <e k="v"/>\n    </b>\n    <d/>\n</a>');
	const d = child(doc.root, 'd');
	expect(applyEdits(doc.text, insertChild(doc, d, { name: 'x', kids: [{ name: 'y' }] }))).toBe('<a>\n    <b>\n        <c/>\n    </b>\n    <d>\n        <x>\n            <y/>\n        </x>\n    </d>\n</a>');
	expect(applyEdits(doc.text, insertChild(doc, b, { name: 'e' }, 0))).toBe('<a>\n    <b>\n        <e/>\n        <c/>\n    </b>\n    <d/>\n</a>');
	const empty = parse('<a>\n    <b>\n    </b>\n</a>');
	expect(applyEdits(empty.text, insertChild(empty, child(empty.root, 'b'), { name: 'e' }))).toBe('<a>\n    <b>\n        <e/>\n    </b>\n</a>');
});

test('removes an element with its line, and a scene with its comment', () => {
	const doc = parse('<a>\n    <!--One-->\n    <s id="1">\n        <x/>\n    </s>\n    <t/>\n</a>');
	expect(applyEdits(doc.text, removeElement(doc, child(doc.root, 's'), { withComment: true }))).toBe('<a>\n    <t/>\n</a>');
	expect(applyEdits(doc.text, removeElement(doc, child(doc.root, 't')))).toBe('<a>\n    <!--One-->\n    <s id="1">\n        <x/>\n    </s>\n</a>');
});

test('keeps CRLF files in CRLF', () => {
	const doc = parse('<a>\r\n    <b/>\r\n</a>');
	expect(applyEdits(doc.text, insertChild(doc, doc.root, { name: 'c' }))).toBe('<a>\r\n    <b/>\r\n    <c/>\r\n</a>');
});

test('render writes four spaces and keeps the attribute order', () => {
	expect(render({ name: 'a', attrs: [['z', '1'], ['b', '2']], kids: [{ name: 'c', attrs: [['k', '&']] }] }, '  ')).toBe('  <a z="1" b="2">\n      <c k="&amp;"/>\n  </a>');
});

test('refuses what is not well formed, with a position', () => {
	for (const bad of ['', '<a>', '<a></b>', '<a b=1/>', '<a b="1" b="2"/>', '<a b="<"/>', 'x<a/>', '<a/><b/>', '<a><!-- x</a>', '<a/>x', '<!DOCTYPE a [<!ENTITY x "y">]><a/>', '<a b="1"c="2"/>', '<a', '<a b', '<a b=', '<a b="', '</a>', '<1/>']) {
		expect(() => parse(bad), bad).toThrow(XmlError);
	}
	try {
		parse('<a>\n  <b>\n</a>');
	} catch (error) {
		expect((error as XmlError & { line: number }).line).toBe(3);
	}
});

test('limits nesting and attribute counts', () => {
	expect(() => parse('<a>'.repeat(1000) + '</a>'.repeat(1000))).toThrow(/deep/);
	expect(() => parse(`<a ${Array.from({ length: 600 }, (_, i) => `k${i}="1"`).join(' ')}/>`)).toThrow(/Too many/);
});

test('fuzz: every truncation and random byte either parses or throws XmlError, never anything else, never a hang', () => {
	const text = fixture('Main.storyboard');
	let seed = 12345;
	const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
	const run = (input: string) => {
		try {
			parse(input);
		} catch (error) {
			expect(error).toBeInstanceOf(XmlError);
		}
	};
	for (let i = 0; i < text.length; i += 7) run(text.slice(0, i));
	const alphabet = '<>/="\'&;!-[]? \n\u0000\ud800a#x';
	for (let n = 0; n < 1500; n++) {
		const chars = [...text.slice(0, 6000)];
		for (let k = 0; k < 1 + Math.floor(random() * 4); k++) chars[Math.floor(random() * chars.length)] = alphabet[Math.floor(random() * alphabet.length)];
		run(chars.join(''));
	}
	for (let n = 0; n < 300; n++) {
		run(Array.from({ length: 40 }, () => alphabet[Math.floor(random() * alphabet.length)]).join(''));
	}
});

test('elements helper lists only elements', () => {
	const doc = parse('<a> text <b/><!--c--> <d/></a>');
	expect(elements(doc.root).map((e: any) => e.name)).toEqual(['b', 'd']);
});
