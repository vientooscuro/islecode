import { expect, test } from 'bun:test';
import { applyEdits, detectFormat, insertMember, parse, removeMember, replaceNode, serialize, valueOf } from '../json.js';

const xcode = '{\n  "a" : {\n    "x" : 1,\n    "z" : "last"\n  },\n  "m" : {\n\n  }\n}';

test('parses with offsets and decodes lazily', () => {
	const root = parse(xcode);
	expect(root.t).toBe('o');
	expect(root.m.map((member: { k: string }) => member.k)).toEqual(['a', 'm']);
	const a = root.m[0];
	expect(xcode.slice(a.v.s, a.v.e)).toBe('{\n    "x" : 1,\n    "z" : "last"\n  }');
	expect(valueOf(xcode, root)).toEqual({ a: { x: 1, z: 'last' }, m: {} });
});

test('decodes escapes and unicode', () => {
	const text = '{"k\\n": "a\\"b\\\\c\\u00e9 \\ud83d\\ude00 \u00e9"}';
	expect(valueOf(text, parse(text))).toEqual({ 'k\n': 'a"b\\c\u00e9 \u{1F600} \u00e9' });
});

test('keeps a __proto__ key as data', () => {
	const text = '{"__proto__": {"x": 1}}';
	const value = valueOf(text, parse(text));
	expect(Object.keys(value)).toEqual(['__proto__']);
	expect(({} as { x?: number }).x).toBeUndefined();
});

test('rejects invalid JSON with an offset', () => {
	for (const bad of ['', '{', '{"a":}', '{"a":1,}', '[1,]', '{"a":1} x', '{"a":"\\q"}', '{"a":"x\ny"}', "{'a':1}", '{"a":01}', '{"a" 1}']) {
		expect(() => parse(bad), bad).toThrow();
	}
	try {
		parse('{\n  "a": ,\n}');
	} catch (error) {
		expect((error as { line: number }).line).toBe(2);
	}
});

test('rejects nesting that is too deep', () => {
	expect(() => parse('['.repeat(1000) + ']'.repeat(1000))).toThrow(/deep/);
});

test('detects the format', () => {
	expect(detectFormat(xcode, parse(xcode))).toEqual({ eol: '\n', indent: '  ', sep: ' : ', empty: 'xcode' });
	const compact = '{\r\n\t"a": {},\r\n\t"b": 1\r\n}\r\n';
	expect(detectFormat(compact, parse(compact))).toEqual({ eol: '\r\n', indent: '\t', sep: ': ', empty: 'compact' });
});

test('serializes as Xcode does', () => {
	const fmt = { eol: '\n', indent: '  ', sep: ' : ', empty: 'xcode' };
	expect(serialize({ value: 'v', state: 'new', n: 1, e: {}, l: [] }, fmt, '')).toBe('{\n  "e" : {\n\n  },\n  "l" : [\n\n  ],\n  "n" : 1,\n  "state" : "new",\n  "value" : "v"\n}');
	expect(serialize('a/b "q" \n é', fmt, '')).toBe('"a/b \\"q\\" \\n é"');
});

test('a value edit changes only its own range', () => {
	const root = parse(xcode);
	const fmt = detectFormat(xcode, root);
	const x = root.m[0].v.m[0].v;
	expect(applyEdits(xcode, [replaceNode(xcode, fmt, x, 2)])).toBe(xcode.replace('"x" : 1', '"x" : 2'));
});

test('inserts in sorted position, appends when unsorted', () => {
	const root = parse(xcode);
	const fmt = detectFormat(xcode, root);
	const a = root.m[0].v;
	expect(applyEdits(xcode, [insertMember(xcode, fmt, a, 'b', 'v')])).toBe(xcode.replace('"x" : 1,', '"b" : "v",\n    "x" : 1,'));
	expect(applyEdits(xcode, [insertMember(xcode, fmt, a, 'zz', 'v')])).toBe(xcode.replace('"z" : "last"', '"z" : "last",\n    "zz" : "v"'));
	const unsorted = '{\n  "b" : 1,\n  "a" : 2\n}';
	const edit = insertMember(unsorted, detectFormat(unsorted, parse(unsorted)), parse(unsorted), 'c', 3);
	expect(applyEdits(unsorted, [edit])).toBe('{\n  "b" : 1,\n  "a" : 2,\n  "c" : 3\n}');
	const before = '{\n  "b" : 1,\n  "a" : 2\n}';
	expect(applyEdits(before, [insertMember(before, detectFormat(before, parse(before)), parse(before), '0', 3)])).toBe('{\n  "b" : 1,\n  "a" : 2,\n  "0" : 3\n}');
});

test('inserts into an empty object and nests', () => {
	const root = parse(xcode);
	const fmt = detectFormat(xcode, root);
	const m = root.m[1].v;
	expect(applyEdits(xcode, [insertMember(xcode, fmt, m, 'k', { s: 'x' })])).toBe(xcode.replace('{\n\n  }', '{\n    "k" : {\n      "s" : "x"\n    }\n  }'));
});

test('removes a member in each position', () => {
	const root = parse(xcode);
	const fmt = detectFormat(xcode, root);
	const a = root.m[0].v;
	expect(applyEdits(xcode, [removeMember(xcode, fmt, a, 0)])).toBe(xcode.replace('    "x" : 1,\n', ''));
	expect(applyEdits(xcode, [removeMember(xcode, fmt, a, 1)])).toBe(xcode.replace(',\n    "z" : "last"', ''));
	expect(applyEdits(xcode, [removeMember(xcode, fmt, root, 0)])).toBe('{\n  "m" : {\n\n  }\n}');
	const one = '{\n  "a" : {\n    "x" : 1\n  }\n}';
	const oneRoot = parse(one);
	expect(applyEdits(one, [removeMember(one, detectFormat(one, oneRoot), oneRoot.m[0].v, 0)])).toBe('{\n  "a" : {\n\n  }\n}');
});

test('uses the document line ending for inserted text', () => {
	const text = xcode.replace(/\n/g, '\r\n');
	const root = parse(text);
	const edit = insertMember(text, detectFormat(text, root), root.m[0].v, 'b', 'v');
	expect(applyEdits(text, [edit])).toBe(text.replace('"x" : 1,', '"b" : "v",\r\n    "x" : 1,'));
});
