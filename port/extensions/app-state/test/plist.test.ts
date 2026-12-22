// Property lists: what plutil prints, read back with every type; the values defaults writes; JSON to edit and back.
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const plist = require('../lib/plist');
const { readFile } = require('../lib/defaults');
const { capture } = require('../lib/exec');

const root = mkdtempSync(join(tmpdir(), 'app-state-plist-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const xml = readFileSync(join(import.meta.dir, 'fixtures/prefs.xml'), 'utf8');
const get = (value: any, key: string) => value.v.find(([name]: [string]) => name === key)?.[1];

test('an XML plist reads with every type: 64-bit integers as text, reals, dates, data, nesting and a __proto__ key', () => {
	const value = plist.parseXml(xml);
	expect(value.t).toBe('dict');
	expect(get(value, 'answer')).toEqual({ t: 'integer', v: '42' });
	expect(get(value, 'big')).toEqual({ t: 'integer', v: '9007199254740993' });
	expect(get(value, 'blob')).toEqual({ t: 'data', v: '3q2+7w==' });
	expect(get(value, 'greeting')).toEqual({ t: 'string', v: 'hello <world> & "quotes"' });
	expect(get(value, 'empty')).toEqual({ t: 'string', v: '' });
	expect(get(value, 'enabled')).toEqual({ t: 'bool', v: true });
	expect(get(value, 'installedAt')).toEqual({ t: 'date', v: '2026-01-01T00:00:00Z' });
	expect(get(value, 'list')).toEqual({ t: 'array', v: [{ t: 'string', v: 'a' }, { t: 'string', v: 'b' }, { t: 'integer', v: '3' }] });
	expect(get(value, 'none')).toEqual({ t: 'array', v: [] });
	expect(get(value, 'ratio')).toEqual({ t: 'real', v: 3.25 });
	expect(get(value, 'whole')).toEqual({ t: 'real', v: 2 });
	expect(get(get(get(value, 'config'), 'nested'), 'when')).toEqual({ t: 'date', v: '1970-01-01T00:00:00Z' });
	expect(get(value, '__proto__')).toEqual({ t: 'string', v: 'kept as a key' });
	expect(() => plist.parseXml('<plist><dict><string>no key</string></dict></plist>')).toThrow('where a <key> belongs');
	expect(() => plist.parseXml('<plist><dict><key>a</key><integer>x</integer></dict></plist>')).toThrow('integer');
	expect(() => plist.parseXml('<plist><dict><key>a</key>')).toThrow();
	expect(() => plist.parseXml('<?xml version="1.0"')).toThrow();
});

test.skipIf(process.platform !== 'darwin')('a binary preferences file reads through plutil in a child with the same values as its XML', async () => {
	const xmlFile = join(root, 'prefs.plist');
	writeFileSync(xmlFile, xml);
	expect(spawnSync('plutil', ['-convert', 'binary1', xmlFile]).status).toBe(0);
	expect(readFileSync(xmlFile).subarray(0, 8).toString()).toBe('bplist00');
	const { entries } = await readFile(xmlFile, capture);
	expect(entries.map((entry: any) => entry.key)).toEqual(plist.parseXml(xml).v.map(([key]: [string]) => key).sort());
	expect(entries.find((entry: any) => entry.key === 'big').value).toEqual({ t: 'integer', v: '9007199254740993' });
	expect(entries.find((entry: any) => entry.key === 'blob').value).toEqual({ t: 'data', v: '3q2+7w==' });
	await expect(readFile(join(root, 'missing.plist'), capture)).rejects.toThrow();
});

test.skipIf(process.platform !== 'darwin')('toXml writes a value plutil reads back as the same typed value, with markup escaped', () => {
	const value = plist.parseXml(xml);
	const file = join(root, 'round.plist');
	writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0">${plist.toXml(value)}</plist>`);
	const lint = spawnSync('plutil', ['-convert', 'xml1', '-o', '-', file], { encoding: 'utf8' });
	expect(lint.status).toBe(0);
	expect(plist.parseXml(lint.stdout)).toEqual({ t: 'dict', v: [...value.v].sort(([a]: [string], [b]: [string]) => (a < b ? -1 : 1)) });
	expect(plist.toXml({ t: 'string', v: '</string><true/>&' })).toBe('<string>&lt;/string&gt;&lt;true/&gt;&amp;</string>');
	expect(plist.toXml({ t: 'dict', v: [['a<b', { t: 'bool', v: false }]] })).toBe('<dict><key>a&lt;b</key><false/></dict>');
});

test('JSON to edit keeps dates, data, 64-bit integers and whole reals, and reads back to the same value', () => {
	const value = plist.parseXml(xml);
	const json = plist.toEditJson(value);
	expect(json.big).toEqual({ $int: '9007199254740993' });
	expect(json.whole).toEqual({ $real: 2 });
	expect(json.blob).toEqual({ $data: '3q2+7w==' });
	expect(json.installedAt).toEqual({ $date: '2026-01-01T00:00:00Z' });
	expect(plist.fromEditJson(JSON.parse(JSON.stringify(json)))).toEqual(value);
	expect(plist.parseEditText(plist.editText(value))).toEqual({ value });
	// A dictionary that looks like one of the forms is wrapped, and unwraps.
	const lookalike = { t: 'dict', v: [['$date', { t: 'string', v: 'not a date' }]] };
	expect(plist.toEditJson(lookalike)).toEqual({ $dict: { $date: 'not a date' } });
	expect(plist.fromEditJson(plist.toEditJson(lookalike))).toEqual(lookalike);
	expect(plist.toPlain(value).big).toBe('9007199254740993');
	expect(plist.toPlain(value).answer).toBe(42);
	expect(plist.toPlain(value).blob).toBe('3q2+7w==');
});

test('edited JSON that a plist cannot hold is an error naming where', () => {
	expect(plist.parseEditText('{"a": [1, null]}').error).toBe('value.a[1]: null has no property list type');
	expect(plist.parseEditText('{"a": 9007199254740993}').error).toContain('beyond 2^53');
	expect(plist.parseEditText('{"d": {"$date": "yesterday"}}').error).toContain('$date takes an ISO 8601 date');
	expect(plist.parseEditText('{"d": {"$data": "not base64!"}}').error).toContain('$data takes base64');
	expect(plist.parseEditText('{"i": {"$int": "1e3"}}').error).toContain('is not an integer');
	expect(plist.parseEditText('{"i": {"$int": "18446744073709551616"}}').error).toContain('out of the 64-bit range');
	expect(plist.parseEditText('{"s": "bell\\u0007"}').error).toContain('control character');
	expect(plist.parseEditText('{"a": ').error).toStartWith('Not valid JSON');
	expect(plist.parseEditText('{"r": {"$real": "abc"}}').error).toContain('$real takes a number');
	expect(plist.parseEditText('[1, 2.5, "x", true, {"$real": 3}]')).toEqual({ value: { t: 'array', v: [{ t: 'integer', v: '1' }, { t: 'real', v: 2.5 }, { t: 'string', v: 'x' }, { t: 'bool', v: true }, { t: 'real', v: 3 }] } });
});

test('a scalar typed into the editor parses by its type, and editText gives the text back', () => {
	expect(plist.parseScalar('integer', ' -12 ')).toEqual({ value: { t: 'integer', v: '-12' } });
	expect(plist.parseScalar('integer', '1.5').error).toContain('not an integer');
	expect(plist.parseScalar('real', '1e-3')).toEqual({ value: { t: 'real', v: 0.001 } });
	expect(plist.parseScalar('real', '1,5').error).toContain('not a number');
	expect(plist.parseScalar('bool', 'YES')).toEqual({ value: { t: 'bool', v: true } });
	expect(plist.parseScalar('bool', 'maybe').error).toBe('A Boolean is true or false');
	expect(plist.parseScalar('date', '2026-02-03 04:05:06')).toEqual({ value: { t: 'date', v: '2026-02-03T04:05:06Z' } });
	expect(plist.parseScalar('date', '2026-02-03T04:05:06+03:00')).toEqual({ value: { t: 'date', v: '2026-02-03T01:05:06Z' } });
	expect(plist.parseScalar('date', '2026-02-31').error).toContain('ISO 8601');
	expect(plist.parseScalar('data', 'de ad BE ef')).toEqual({ value: { t: 'data', v: '3q2+7w==' } });
	expect(plist.parseScalar('data', 'abc').error).toContain('hexadecimal');
	expect(plist.parseScalar('string', 'any <text> & "more"')).toEqual({ value: { t: 'string', v: 'any <text> & "more"' } });
	expect(plist.editText({ t: 'data', v: '3q2+7w==' })).toBe('deadbeef');
	expect(plist.editText({ t: 'bool', v: false })).toBe('false');
	expect(plist.preview({ t: 'data', v: '3q2+7w==' })).toBe('4 bytes: deadbeef');
	expect(plist.preview({ t: 'string', v: 'two\nlines' })).toBe('two\u23celines');
	expect(plist.preview({ t: 'dict', v: [['a', { t: 'bool', v: true }]] })).toBe('1 key');
});

test('checkValue takes only well-formed typed values from the page', () => {
	expect(plist.checkValue({ t: 'dict', v: [['k', { t: 'integer', v: '5' }]] })).toEqual({ t: 'dict', v: [['k', { t: 'integer', v: '5' }]] });
	expect(() => plist.checkValue({ t: 'integer', v: 5 })).toThrow('Not a valid Integer');
	expect(() => plist.checkValue({ t: 'dict', v: { k: 1 } })).toThrow('Not a valid Dictionary');
	expect(() => plist.checkValue({ t: 'date', v: 'soon' })).toThrow('Not a valid Date');
	expect(() => plist.checkValue({ t: 'string', v: '\u0001' })).toThrow('control character');
	expect(() => plist.checkValue({ t: 'function' })).toThrow('Not a property list value');
	let deep: any = { t: 'string', v: 'x' };
	for (let index = 0; index < 70; index++) deep = { t: 'array', v: [deep] };
	expect(() => plist.checkValue(deep)).toThrow('nests too deeply');
});
