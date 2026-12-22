'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { read, write } = require('../lib/formats');

const entries = (text, options) => Object.fromEntries(read(text, options).entries.map(entry => [entry.key, entry.forms ? { ...entry.forms } : entry.value]));
const put = (text, options, key, value, after) => write(text, [{ key, locale: options.locale, ...typeof value === 'string' ? { value } : { forms: value }, after }], options);
/** Only `added` is new: every other byte is as before. */
function only(before, after, added) {
	assert.strictEqual(after.replace(added, ''), before, 'other bytes changed');
}

test('i18next JSON: nested keys, plurals, order and bytes', () => {
	const options = { kind: 'json', flavor: 'i18next', locale: 'de' };
	const text = '{\n  "checkout": {\n    "title": "Kasse",\n    "pay": "Zahlen"\n  },\n  "n_one": "ein",\n  "n_other": "{{count}}"\n}\n';
	assert.deepStrictEqual(entries(text, options), { 'checkout.title': 'Kasse', 'checkout.pay': 'Zahlen', n: { one: 'ein', other: '{{count}}' } });
	const out = put(text, options, 'checkout.total', 'Summe', ['checkout.title']);
	only(text, out, '    "total": "Summe",\n');
	assert.deepStrictEqual(Object.keys(JSON.parse(out).checkout), ['title', 'total', 'pay']);
	assert.deepStrictEqual(Object.keys(JSON.parse(put(text, options, 'z', 'Z', ['n']))), ['checkout', 'n_one', 'n_other', 'z']);
	assert.deepStrictEqual(Object.keys(JSON.parse(put('{"n_one":"a","n_other":"b","q":"c"}', options, 'z', 'Z', ['n']))), ['n_one', 'n_other', 'z', 'q']);
	const plural = put(text, options, 'cart.items', { one: 'a', other: 'b' }, []);
	assert.deepStrictEqual(JSON.parse(plural).cart, { items_one: 'a', items_other: 'b' });
});

test('flat react-intl JSON stays flat, CRLF stays CRLF', () => {
	const options = { kind: 'json', flavor: 'react-intl', locale: 'fr' };
	const text = '{\r\n\t"a.b": "x"\r\n}';
	const out = put(text, options, 'a.c', 'y', ['a.b']);
	assert.strictEqual(out, '{\r\n\t"a.b": "x",\r\n\t"a.c": "y"\r\n}');
	assert.strictEqual(put('{}\n', options, 'k', 'v'), '{\n\t"k": "v"\n}\n');
});

test('ARB keeps metadata out of the keys', () => {
	const text = '{\n  "@@locale": "en",\n  "hello": "Hi {name}",\n  "@hello": { "description": "Greeting", "maxLength": 20 }\n}\n';
	const [entry] = read(text, { kind: 'arb' }).entries;
	assert.deepStrictEqual([entry.key, entry.value, entry.description, entry.maxLength], ['hello', 'Hi {name}', 'Greeting', 20]);
});

test('xcstrings: add a localization in place', () => {
	const text = `{
  "sourceLanguage" : "en",
  "strings" : {
    "Pay" : {
      "localizations" : {
        "de" : { "stringUnit" : { "state" : "translated", "value" : "Zahlen" } }
      }
    },
    "Total" : {
    }
  },
  "version" : "1.0"
}
`;
	const options = { kind: 'xcstrings' };
	const out = write(text, [{ key: 'Pay', locale: 'fr', value: 'Payer' }, { key: 'Total', locale: 'de', value: 'Summe' }], options);
	const data = JSON.parse(out).strings;
	assert.strictEqual(data.Pay.localizations.fr.stringUnit.value, 'Payer');
	assert.strictEqual(data.Total.localizations.de.stringUnit.value, 'Summe');
	assert.match(out, /"Zahlen" } },\n {8}"fr" : \{\n/);
	const result = read(out, options);
	assert.deepStrictEqual(result.locales.sort(), ['de', 'en', 'fr']);
});

test('Android strings and plurals', () => {
	const options = { kind: 'android', locale: 'de' };
	const text = '<resources>\n    <!-- <string name="old">x</string> -->\n    <string name="a">It\\\'s &amp; %1$s</string>\n    <string name="id" translatable="false">1</string>\n    <string name="c">C</string>\n</resources>\n';
	assert.deepStrictEqual(entries(text, options), { a: 'It\'s & %1$s', c: 'C' });
	const out = put(text, options, 'b', 'B\'s <x>', ['a']);
	only(text, out, '\n    <string name="b">B\\\'s &lt;x&gt;</string>');
	assert.strictEqual(entries(out, options).b, 'B\'s <x>');
	const plural = put(text, options, 'n', { one: '%d Ding', other: '%d Dinge' });
	assert.deepStrictEqual(entries(plural, options).n, { one: '%d Ding', other: '%d Dinge' });
});

test('Apple .strings', () => {
	const options = { kind: 'strings', locale: 'de' };
	const text = '/* Button */\n"pay" = "Zahlen";\n"end" = "Ende";\n';
	const out = put(text, options, 'total', 'Summe "1"', ['pay']);
	assert.strictEqual(out, '/* Button */\n"pay" = "Zahlen";\n"total" = "Summe \\"1\\"";\n"end" = "Ende";\n');
	assert.strictEqual(entries(out, options).total, 'Summe "1"');
});

test('gettext: fill an empty msgstr, drop fuzzy, plural forms', () => {
	const options = { kind: 'po', locale: 'ru' };
	const text = 'msgid ""\nmsgstr "Plural-Forms: nplurals=3; plural=0;\\n"\n\n#, fuzzy\nmsgid "Pay"\nmsgstr "old"\n\nmsgid "%d file"\nmsgid_plural "%d files"\nmsgstr[0] ""\nmsgstr[1] ""\nmsgstr[2] ""\n\nmsgid "Keep"\nmsgstr "K"\n';
	assert.strictEqual(entries(text, options).Pay, '');
	const out = write(text, [{ key: 'Pay', locale: 'ru', value: 'New' }, { key: '%d file', locale: 'ru', forms: { one: 'a %d', few: 'b %d', many: 'c %d', other: 'd %d' } }], options);
	assert.strictEqual(out, 'msgid ""\nmsgstr "Plural-Forms: nplurals=3; plural=0;\\n"\n\nmsgid "Pay"\nmsgstr "New"\n\nmsgid "%d file"\nmsgid_plural "%d files"\nmsgstr[0] "a %d"\nmsgstr[1] "b %d"\nmsgstr[2] "c %d"\n\nmsgid "Keep"\nmsgstr "K"\n');
});

test('Rails YAML: nested keys, plurals, insertion', () => {
	const options = { kind: 'yaml', locale: 'de' };
	const text = 'de:\n  cart:\n    # note\n    title: "Korb"\n    n:\n      one: ein\n      other: "%{count}"\n  bye: Ciao # x\n';
	assert.deepStrictEqual(entries(text, options), { 'cart.title': 'Korb', 'cart.n': { one: 'ein', other: '%{count}' }, bye: 'Ciao' });
	const out = put(text, options, 'cart.pay', 'Zahlen', ['cart.title']);
	only(text, out, '    pay: "Zahlen"\n');
	assert.strictEqual(entries(put(text, options, 'new.deep', 'x'), options)['new.deep'], 'x');
});

test('names from a file: unknown locales and forms are dropped, prototype names stay keys', () => {
	const text = JSON.stringify({ sourceLanguage: '<b>', strings: { constructor: { localizations: {
		'de': { variations: { plural: { one: { stringUnit: { value: 'a' } }, toString: { stringUnit: { value: 'x' } } } } },
		'de`](command:x)': { stringUnit: { value: 'y' } },
	} } } });
	const result = read(text, { kind: 'xcstrings' });
	assert.deepStrictEqual([result.source, result.locales.sort()], ['en', ['de', 'en']]);
	const { forms } = result.entries.find(entry => entry.forms);
	assert.strictEqual(Object.getPrototypeOf(forms), null);
	assert.deepStrictEqual(Object.keys(forms), ['one']);
});

test('duplicates are reported', () => {
	assert.strictEqual(read('{"a":"1","a":"2"}', { kind: 'json' }).duplicates.length, 1);
	assert.strictEqual(read('"a" = "1";\n"a" = "2";\n', { kind: 'strings' }).duplicates[0].line, 1);
});
