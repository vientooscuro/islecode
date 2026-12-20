import { expect, test } from 'bun:test';

const { parse, quote, PlistError } = require('../lib/plist');

test('parses dicts, arrays, quoted and bare strings, comments', () => {
	const text = `// !$*UTF8*$!
{
	a = 1; /* note */
	b = "x y";
	c = ( one, "two", /* c */ three, );
	d = { e = f/g.h; };
}`;
	expect(parse(text).value).toEqual({ a: '1', b: 'x y', c: ['one', 'two', 'three'], d: { e: 'f/g.h' } });
});

test('decodes escapes in quoted strings', () => {
	expect(parse('{ a = "q\\"\\\\\\n\\t"; }').value.a).toBe('q"\\\n\t');
});

test('records the span of each object under objects', () => {
	const text = '{ objects = { AAA /* x */ = {isa = PBXGroup; }; BBB = {isa = PBXGroup; }; }; }';
	const { spans } = parse(text);
	const [start, end] = spans.get('AAA');
	expect(text.slice(start, end)).toBe('{isa = PBXGroup; }');
});

test('refuses a file with merge conflict markers', () => {
	expect(() => parse('{\n<<<<<<< HEAD\na = 1;\n=======\na = 2;\n>>>>>>> x\n}')).toThrow(/merge conflict/);
});

test('reports the line of a syntax error', () => {
	try {
		parse('{\n a = ;\n}');
		throw new Error('no error');
	} catch (error: any) {
		expect(error).toBeInstanceOf(PlistError);
		expect(error.line).toBe(2);
	}
});

test('quote leaves safe strings bare and quotes the rest', () => {
	expect(quote('Item.swift')).toBe('Item.swift');
	expect(quote('My File.swift')).toBe('"My File.swift"');
	expect(quote('<group>')).toBe('"<group>"');
	expect(quote('a"b')).toBe('"a\\"b"');
	expect(quote('')).toBe('""');
});

test('deep nesting and every truncation fail quickly with a PlistError, never a hang or a stack overflow', () => {
	expect(() => parse('{ a = ' + '('.repeat(100000))).toThrow(PlistError);
	expect(() => parse('{ a = ' + '{ b = '.repeat(100000))).toThrow(PlistError);
	const text = '// !$*UTF8*$!\n{ objects = { A /* x */ = {isa = PBXGroup; children = ( B, "c d", ); }; }; rootObject = A; }';
	const started = performance.now();
	for (let end = 0; end < text.length; end++) {
		try { parse(text.slice(0, end)); } catch (error) { expect(error).toBeInstanceOf(PlistError); }
	}
	expect(performance.now() - started).toBeLessThan(500);
});
