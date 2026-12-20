import { describe, expect, test } from 'bun:test';

const { scan } = require('../lib/scan');
const { compute } = require('../lib/regions');
const { evaluate } = require('../lib/expr');

const env = {
	identifier: (name: string) => (name === 'ON' ? true : name === 'OFF' ? false : undefined),
	call: () => undefined,
};
const regions = (...rows: string[]) => {
	const { directives } = scan(rows.join('\n'), 'swift');
	return compute(directives, (directive: any, unknowns: Set<string>) => evaluate('swift', directive.parsed, env, unknowns), rows.length);
};

describe('inactive ranges', () => {
	test('the body of a false branch is inactive, directive lines are not', () => {
		const result = regions('#if OFF', 'a', 'b', '#else', 'c', '#endif');
		expect(result.inactive).toEqual([{ start: 1, end: 2 }]);
		expect(result.clauses.get(0).state).toBe('inactive');
		expect(result.clauses.get(3).state).toBe('active');
	});

	test('after a taken branch every #elseif and #else is inactive', () => {
		const result = regions('#if ON', 'a', '#elseif ON', 'b', '#elseif UNKNOWN', 'c', '#else', 'd', '#endif');
		expect(result.inactive).toEqual([{ start: 3, end: 3 }, { start: 5, end: 5 }, { start: 7, end: 7 }]);
	});

	test('an unknown branch dims nothing, and what follows it is unknown unless itself false or after a true one', () => {
		const result = regions('#if UNKNOWN', 'a', '#elseif ON', 'b', '#elseif OFF', 'c', '#else', 'd', '#endif');
		expect(result.inactive).toEqual([{ start: 5, end: 5 }, { start: 7, end: 7 }]);
		expect([0, 2, 4, 6].map(line => result.clauses.get(line).state)).toEqual(['unknown', 'unknown', 'inactive', 'inactive']);
		expect(regions('#if UNKNOWN', 'a', '#else', 'b', '#endif').inactive).toEqual([]);
		expect(result.clauses.get(0).unknowns).toEqual(['UNKNOWN']);
	});

	test('#if inside an inactive branch is covered by the outer range, not added again', () => {
		const result = regions('#if OFF', '#if ON', 'a', '#else', 'b', '#endif', '#endif', 'tail');
		expect(result.inactive).toEqual([{ start: 1, end: 5 }]);
		expect(result.clauses.get(1).state).toBe('inactive');
	});

	test('a false branch inside an unknown one is still inactive', () => {
		const result = regions('#if UNKNOWN', '#if OFF', 'a', '#endif', '#endif');
		expect(result.inactive).toEqual([{ start: 2, end: 2 }]);
		expect(result.clauses.get(0).state).toBe('unknown');
	});

	test('a true branch inside an unknown one is unknown, not active', () => {
		expect(regions('#if UNKNOWN', '#if ON', 'a', '#endif', '#endif').clauses.get(1).state).toBe('unknown');
	});

	test('an empty branch adds no range', () => {
		expect(regions('#if OFF', '#endif').inactive).toEqual([]);
	});

	test('an #if the document leaves open runs to its last line', () => {
		expect(regions('#if OFF', 'a', 'b').inactive).toEqual([{ start: 1, end: 2 }]);
	});

	test('a stray #else or #endif is ignored', () => {
		expect(regions('#endif', '#else', 'a', '#if OFF', 'b', '#endif').inactive).toEqual([{ start: 4, end: 4 }]);
	});

	test('a condition that does not parse is unknown and dims nothing', () => {
		const result = regions('#if ON &&', '', 'a', '#endif');
		expect(result.inactive).toEqual([]);
	});

	test('a continued condition starts the body after its last line', () => {
		expect(regions('#if OFF ||', '   OFF', 'a', '#endif').inactive).toEqual([{ start: 2, end: 2 }]);
	});
});
