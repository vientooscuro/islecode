import { describe, expect, test } from 'bun:test';

const { scan } = require('../lib/scan');

const lines = (...rows: string[]) => rows.join('\n');
const shape = (text: string, language = 'swift') => scan(text, language).directives.map((d: any) => [d.line, d.kind, d.text]);

describe('Swift directives', () => {
	test('nested #if, #elseif, #else and #endif with their lines and conditions', () => {
		const text = lines(
			'import UIKit',
			'#if APP_A',
			'  #if DEBUG // a comment',
			'  let x = 1',
			'  #endif',
			'#elseif APP_B && !DEBUG',
			'#else',
			'#endif',
		);
		expect(shape(text)).toEqual([
			[1, 'if', 'APP_A'],
			[2, 'if', 'DEBUG'],
			[4, 'endif', ''],
			[5, 'elseif', 'APP_B && !DEBUG'],
			[6, 'else', ''],
			[7, 'endif', ''],
		]);
	});

	test('directives inside block comments, nested ones included, are skipped', () => {
		const text = lines(
			'/* outer',
			'   /* inner */',
			'#if INSIDE_COMMENT',
			'*/',
			'#if REAL /* trailing',
			'#endif',
			'*/',
			'#endif',
		);
		expect(shape(text)).toEqual([[4, 'if', 'REAL'], [7, 'endif', '']]);
	});

	test('directives inside multi-line and raw strings are skipped, one-line strings end at the line', () => {
		const text = lines(
			'let a = """',
			'#if IN_STRING',
			'"""',
			'let b = #"""',
			'"""',
			'#if IN_RAW_STRING',
			'"""#',
			'let c = "/* not a comment"',
			'let d = #"quote " inside"#',
			'let e = "unterminated',
			'#if AFTER_STRINGS',
			'#endif',
		);
		expect(shape(text)).toEqual([[10, 'if', 'AFTER_STRINGS'], [11, 'endif', '']]);
	});

	test('a line comment hides a directive, # elsewhere in a line is not one', () => {
		expect(shape(lines('// #if COMMENTED', 'let x = y #if', '  #if INDENTED', '#endif'))).toEqual([[2, 'if', 'INDENTED'], [3, 'endif', '']]);
	});

	test('#ifdef-like words are not Swift directives', () => {
		expect(shape(lines('#iffy', '#ifdef X', '#endif'))).toEqual([[2, 'endif', '']]);
	});

	test('a condition that ends with && or an open parenthesis continues on the next line', () => {
		const result = scan(lines('#if APP_A &&', '   DEBUG', 'let x = 1', '#endif'), 'swift');
		expect(result.directives[0]).toMatchObject({ line: 0, endLine: 1, kind: 'if', text: 'APP_A &&    DEBUG' });
		expect(result.directives[0].parsed.tree).toBeDefined();
	});

	test('conditions are parsed once, at scan time', () => {
		const [directive] = scan('#if os(iOS) || os(visionOS)\n#endif', 'swift').directives;
		expect(directive.parsed.tree.t).toBe('or');
	});

	test('a document without # is not scanned', () => {
		expect(scan('let x = 1\n', 'swift').directives).toEqual([]);
	});
});

describe('C directives', () => {
	test('#ifdef, #ifndef, #elif and spaces after #', () => {
		const text = lines('#ifdef DEBUG', '#elif LEVEL > 1', '# elifndef APP_B', '#  else', '#endif', '#ifndef GUARD_H', '#endif');
		expect(shape(text, 'objective-c')).toEqual([
			[0, 'if', 'defined(DEBUG)'],
			[1, 'elseif', 'LEVEL > 1'],
			[2, 'elseif', '!defined(APP_B)'],
			[3, 'else', ''],
			[4, 'endif', ''],
			[5, 'if', '!defined(GUARD_H)'],
			[6, 'endif', ''],
		]);
	});

	test('#define and #undef names are collected, a backslash continues a directive', () => {
		const result = scan(lines('#define LOCAL 1', '#undef OTHER', '#if defined(A) && \\', '    defined(B)', 'int x;', '#endif'), 'objective-c');
		expect([...result.defines].sort()).toEqual(['LOCAL', 'OTHER']);
		expect(result.directives[0]).toMatchObject({ line: 2, endLine: 3, text: 'defined(A) &&      defined(B)' });
	});

	test('comments, strings and character literals hide directive-like text; C comments do not nest', () => {
		const text = lines('/* /* #if A */', '#if B', 'char *s = "#if C /*";', "char q = '\"';", '#endif');
		expect(shape(text, 'objective-cpp')).toEqual([[1, 'if', 'B'], [4, 'endif', '']]);
	});

	test('a language without a dialect is not scanned', () => {
		expect(scan('#if A\n#endif', 'plaintext').directives).toEqual([]);
	});
});
