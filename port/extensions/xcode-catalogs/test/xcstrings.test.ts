import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyEdits } from '../json.js';
import { open, rowsOf, languagesOf, operations } from '../xcstrings.js';

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const basic = fixture('basic.xcstrings');
const compact = fixture('compact-style.xcstrings');

function run(text: string, name: string, args: object) {
	const doc = open(text);
	return applyEdits(text, (operations as Record<string, Function>)[name](doc, args));
}
// The lines that differ once the common head and tail are cut away: positional, so a repeated line still counts.
const lines = (a: string, b: string) => {
	const x = a.split('\n');
	const y = b.split('\n');
	let head = 0;
	while (head < x.length && head < y.length && x[head] === y[head]) head++;
	let tail = 0;
	while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
	return { removed: x.slice(head, x.length - tail), added: y.slice(head, y.length - tail) };
};

test('rows read keys, comments, states and languages', () => {
	const doc = open(basic);
	expect(doc.source).toBe('en');
	expect(languagesOf(doc)).toEqual(['en', 'ru']);
	const rows = new Map(rowsOf(doc).map((row: { k: string }) => [row.k, row]));
	expect(rows.size).toBe(8);
	expect(rows.get('Apply "filter"')).toMatchObject({ c: 'Button\nlabel', x: 'manual', l: { ru: { u: [{ p: [], s: 'translated', v: 'Применить фильтр' }] } } });
	expect(rows.get('files.count').l.ru.u.map((unit: { p: string[]; s: string }) => [unit.p.join('.'), unit.s])).toEqual([['plural.one', 'translated'], ['plural.few', 'new'], ['plural.other', 'needs_review']]);
	expect(rows.get('greeting')).toMatchObject({ nt: true });
	expect(rows.get('greeting').l.en.u.map((unit: { p: string[] }) => unit.p.join('.'))).toEqual(['device.iphone', 'device.mac']);
	expect(rows.get('old.key').x).toBe('stale');
	expect(rows.get('with.subs').l.en.sub).toBe(true);
	expect(rows.get('zzz.unknown').extra).toContain('futureField');
	expect(rows.get('%@').l).toEqual({});
});

test('opening and reading never changes the text', () => {
	for (const text of [basic, compact, basic.replace(/\n/g, '\r\n'), fixture('empty.xcstrings')]) {
		const doc = open(text);
		rowsOf(doc);
		expect(doc.text).toBe(text);
	}
});

test('a catalog that is not one is an error with a message', () => {
	expect(() => open(fixture('invalid.xcstrings'))).toThrow(/line 5/);
	expect(() => open('[]')).toThrow(/not a string catalog/i);
	expect(() => open('{"strings": 1}')).toThrow(/not a string catalog/i);
	expect(rowsOf(open('{"sourceLanguage":"en","version":"1.0"}'))).toEqual([]);
});

test('editing a value changes its own line only', () => {
	const out = run(basic, 'setValue', { key: 'Apply "filter"', lang: 'ru', path: [], value: 'Фильтр "x"' });
	expect(lines(basic, out)).toEqual({ removed: ['            "value" : "Применить фильтр"'], added: ['            "value" : "Фильтр \\"x\\""'] });
});

test('editing a value in a state new turns it translated, needs_review stays', () => {
	const out = run(basic, 'setValue', { key: 'files.count', lang: 'ru', path: ['plural', 'few'], value: '%lld файла!' });
	expect(lines(basic, out)).toEqual({ removed: ['                  "state" : "new",', '                  "value" : "%lld файла"'], added: ['                  "state" : "translated",', '                  "value" : "%lld файла!"'] });
	const review = run(basic, 'setValue', { key: 'files.count', lang: 'ru', path: ['plural', 'other'], value: 'x' });
	expect(lines(basic, review).removed).toEqual(['                  "value" : "%lld файлов"']);
});

test('a value for a missing language creates its unit in place', () => {
	const out = run(basic, 'setValue', { key: 'old.key', lang: 'de', path: [], value: 'Alt' });
	const doc = open(out);
	const row = rowsOf(doc).find((r: { k: string }) => r.k === 'old.key');
	expect(row.l.de.u).toEqual([{ p: [], s: 'translated', v: 'Alt' }]);
	expect(out.indexOf('"de"')).toBeGreaterThan(out.indexOf('"en"'));
	expect(lines(basic, out).removed).toEqual([]);
	expect(lines(basic, out).added.some(line => line.includes('"value" : "Alt"'))).toBe(true);
	const empty = run(basic, 'setValue', { key: '%@', lang: 'en', path: [], value: 'Hi' });
	expect(open(empty).text).toContain('"%@" : {\n      "localizations" : {');
});

test('state, comment, shouldTranslate and extraction state', () => {
	expect(lines(basic, run(basic, 'setState', { key: 'files.count', lang: 'ru', path: ['plural', 'few'], state: 'needs_review' }))).toEqual({ removed: ['                  "state" : "new",'], added: ['                  "state" : "needs_review",'] });
	const noComment = run(basic, 'setComment', { key: 'Apply "filter"', comment: '' });
	expect(lines(basic, noComment)).toEqual({ removed: ['      "comment" : "Button\\nlabel",'], added: [] });
	expect(lines(basic, run(basic, 'setComment', { key: 'old.key', comment: 'Why' })).added).toEqual(['      "comment" : "Why",']);
	expect(lines(basic, run(basic, 'setShouldTranslate', { key: 'greeting', value: true }))).toEqual({ removed: ['      },', '      "shouldTranslate" : false'], added: ['      }'] });
	expect(run(basic, 'setShouldTranslate', { key: 'old.key', value: false })).toContain('"shouldTranslate" : false');
	expect(lines(basic, run(basic, 'setExtraction', { key: 'old.key', value: 'manual' }))).toEqual({ removed: ['      "extractionState" : "stale",'], added: ['      "extractionState" : "manual",'] });
});

test('adding and deleting a key', () => {
	const added = run(basic, 'addKey', { key: 'new.key', comment: 'C' });
	expect(added).toContain('    "new.key" : {\n      "comment" : "C",\n      "extractionState" : "manual"\n    },\n    "old.key"');
	expect(() => run(basic, 'addKey', { key: 'old.key' })).toThrow(/exists/);
	const deleted = run(basic, 'deleteKey', { key: 'old.key' });
	expect(rowsOf(open(deleted)).length).toBe(7);
	expect(lines(basic, deleted).added).toEqual([]);
	expect(() => run(basic, 'deleteKey', { key: 'nope' })).toThrow(/not found/i);
	const last = run(basic, 'deleteKey', { key: 'zzz.unknown' });
	expect(last).toContain('    }\n  },\n  "version"');
	const emptied = ['%@'].reduce((text) => text, run(fixture('empty.xcstrings'), 'addKey', { key: 'a' }));
	expect(run(emptied, 'deleteKey', { key: 'a' })).toBe(fixture('empty.xcstrings'));
});

test('adding a language adds a new unit to each translatable key', () => {
	const out = run(basic, 'addLanguage', { lang: 'de' });
	const rows = rowsOf(open(out));
	expect(languagesOf(open(out))).toEqual(['en', 'de', 'ru']);
	const byKey = new Map(rows.map((row: { k: string }) => [row.k, row]));
	expect(byKey.get('Apply "filter"').l.de.u).toEqual([{ p: [], s: 'new', v: '' }]);
	expect(byKey.get('greeting').l.de).toBeUndefined();
	expect(byKey.get('%@').l.de).toBeUndefined();
	expect(byKey.get('files.count').l.de.u.map((unit: { p: string[] }) => unit.p.join('.'))).toEqual(['plural.one', 'plural.other']);
	expect(() => run(basic, 'addLanguage', { lang: 'ru' })).toThrow(/exists/);
});

test('plural: convert a unit and add a category', () => {
	const out = run(basic, 'addPlural', { key: 'Apply "filter"', lang: 'en' });
	const row = rowsOf(open(out)).find((r: { k: string }) => r.k === 'Apply "filter"');
	expect(row.l.en.u.map((unit: { p: string[]; v: string }) => [unit.p.join('.'), unit.v])).toEqual([['plural.one', 'Apply "filter"'], ['plural.other', 'Apply "filter"']]);
	const more = run(basic, 'addCase', { key: 'files.count', lang: 'en', path: ['plural'], name: 'zero' });
	expect(rowsOf(open(more)).find((r: { k: string }) => r.k === 'files.count').l.en.u.map((unit: { p: string[] }) => unit.p[1])).toEqual(['zero', 'one', 'other']);
	expect(() => run(basic, 'addCase', { key: 'files.count', lang: 'en', path: ['plural'], name: 'one' })).toThrow(/exists/);
});

test('unknown content survives every edit', () => {
	const out = run(basic, 'setValue', { key: 'zzz.unknown', lang: 'en', path: [], value: 'Z2' });
	expect(out).toContain('"futureField"');
	expect(out).toContain('"extra" : true');
	expect(out).toContain('"futureTop"');
	expect(lines(basic, out).removed).toEqual(['            "value" : "Z"']);
	expect(run(basic, 'setComment', { key: 'with.subs', comment: 'c' })).toContain('"substitutions"');
});

test('the compact style and CRLF are kept in inserted text', () => {
	const out = run(compact, 'addKey', { key: 'b.key' });
	expect(out).toContain('"b.key": {');
	expect(out.endsWith('\n')).toBe(true);
	const crlf = run(basic.replace(/\n/g, '\r\n'), 'addKey', { key: 'b.key' });
	expect(crlf.replace(/\r\n/g, '')).not.toContain('\n');
});

test('thousands of keys open quickly', () => {
	const strings: Record<string, unknown> = {};
	for (let i = 0; i < 5000; i++) {
		strings[`key.${String(i).padStart(5, '0')}`] = { localizations: { en: { stringUnit: { state: 'translated', value: `v${i}` } }, ru: { stringUnit: { state: 'new', value: '' } } } };
	}
	const text = JSON.stringify({ sourceLanguage: 'en', strings, version: '1.0' }, null, 2);
	const t = performance.now();
	const doc = open(text);
	expect(rowsOf(doc).length).toBe(5000);
	expect(performance.now() - t).toBeLessThan(500);
});
