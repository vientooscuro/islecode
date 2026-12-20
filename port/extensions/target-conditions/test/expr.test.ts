import { describe, expect, test } from 'bun:test';

const { parse, evaluate } = require('../lib/expr');

const swiftEnv = (defined: string[], known: string[], calls: Record<string, boolean | undefined> = {}) => ({
	identifier: (name: string) => (defined.includes(name) ? true : known.includes(name) ? false : undefined),
	call: (name: string, arg: string) => calls[`${name}(${arg})`],
});

const swift = (text: string, env: any, unknowns?: Set<string>) => evaluate('swift', parse('swift', text), env, unknowns);

describe('Swift conditions', () => {
	const env = swiftEnv(['APP_A', 'DEBUG'], ['APP_B', 'FEATURE'], { 'os(iOS)': true, 'os(macOS)': false, 'targetEnvironment(simulator)': false });

	test('identifiers are true when set, false when only another target sets them, unknown otherwise', () => {
		expect(swift('APP_A', env)).toBe(true);
		expect(swift('APP_B', env)).toBe(false);
		expect(swift('MYSTERY', env)).toBeUndefined();
	});

	test('&&, || and ! keep a known answer whatever the unknown side is', () => {
		expect(swift('APP_B && MYSTERY', env)).toBe(false);
		expect(swift('MYSTERY && APP_B', env)).toBe(false);
		expect(swift('APP_A || MYSTERY', env)).toBe(true);
		expect(swift('MYSTERY || APP_A', env)).toBe(true);
		expect(swift('APP_A && MYSTERY', env)).toBeUndefined();
		expect(swift('APP_B || MYSTERY', env)).toBeUndefined();
		expect(swift('!MYSTERY', env)).toBeUndefined();
		expect(swift('!APP_B', env)).toBe(true);
	});

	test('precedence and parentheses: && binds tighter than ||', () => {
		expect(swift('APP_B && APP_A || DEBUG', env)).toBe(true);
		expect(swift('APP_B && (APP_A || DEBUG)', env)).toBe(false);
		expect(swift('!(APP_A && DEBUG)', env)).toBe(false);
		expect(swift('!!APP_A', env)).toBe(true);
	});

	test('calls go to the environment with their argument text, canImport stays unknown', () => {
		expect(swift('os(iOS) && !targetEnvironment(simulator)', env)).toBe(true);
		expect(swift('os(macOS) || APP_B', env)).toBe(false);
		const unknowns = new Set<string>();
		expect(swift('canImport(UIKit.UIView, _version: 2) && APP_A', env, unknowns)).toBeUndefined();
		expect([...unknowns]).toEqual(['canImport(UIKit.UIView, _version: 2)']);
	});

	test('true and false literals', () => {
		expect(swift('false', env)).toBe(false);
		expect(swift('true && APP_A', env)).toBe(true);
	});

	test('the names behind an unknown result are collected', () => {
		const unknowns = new Set<string>();
		swift('MYSTERY || OTHER && APP_A', env, unknowns);
		expect([...unknowns].sort()).toEqual(['MYSTERY', 'OTHER']);
	});

	test('text that does not parse is an error and evaluates to unknown', () => {
		for (const text of ['', 'APP_A &&', '(APP_A', 'APP_A APP_B', 'os(iOS', '&& APP_A']) {
			const parsed = parse('swift', text);
			expect(parsed.error).toBeString();
			expect(evaluate('swift', parsed, env)).toBeUndefined();
		}
	});
});

const cEnv = (macros: Record<string, string>, known: string[], defines: string[] = []) => ({
	macro(name: string) {
		if (defines.includes(name)) return { defined: undefined };
		if (name in macros) return { defined: true, value: /^\d+$/.test(macros[name]) ? Number(macros[name]) : undefined };
		return known.includes(name) ? { defined: false } : { defined: undefined };
	},
});
const c = (text: string, env: any) => evaluate('c', parse('c', text), env);

describe('C conditions', () => {
	const env = cEnv({ DEBUG: '1', LEVEL: '2', NAME: 'text' }, ['APP_B'], ['LOCAL']);

	test('defined, with and without parentheses', () => {
		expect(c('defined(DEBUG)', env)).toBe(true);
		expect(c('defined DEBUG && !defined(APP_B)', env)).toBe(true);
		expect(c('defined(SOMETHING_FROM_A_HEADER)', env)).toBeUndefined();
		expect(c('defined(LOCAL)', env)).toBeUndefined();
	});

	test('integers, comparison and arithmetic', () => {
		expect(c('LEVEL >= 2', env)).toBe(true);
		expect(c('LEVEL * 2 == 4 && DEBUG', env)).toBe(true);
		expect(c('0', env)).toBe(false);
		expect(c('0x10 > 15', env)).toBe(true);
		expect(c('APP_B', env)).toBe(false);
		expect(c('(LEVEL - 2) ? 1 : 0', env)).toBe(false);
		expect(c('1 / 0', env)).toBeUndefined();
	});

	test('a macro with a value that is not a number, a call and an unknown macro are unknown', () => {
		expect(c('NAME', env)).toBeUndefined();
		expect(c('__has_include(<UIKit/UIKit.h>)', env)).toBeUndefined();
		expect(c('__has_include(<UIKit/UIKit.h>) && APP_B', env)).toBe(false);
		expect(c('HEADER_MACRO > 1 || DEBUG', env)).toBe(true);
	});

	test('a ternary with an unknown test is known only when both arms agree', () => {
		expect(c('MYSTERY ? 1 : 1', env)).toBe(true);
		expect(c('MYSTERY ? 1 : 0', env)).toBeUndefined();
	});

	test('text that does not parse is an error', () => {
		expect(parse('c', 'defined(').error).toBeString();
		expect(parse('c', 'A +').error).toBeString();
	});
});
