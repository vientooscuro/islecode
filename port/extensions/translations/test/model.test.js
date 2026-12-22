'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { group, classify } = require('../lib/detect');
const { build, problems, reach, unknownKey } = require('../lib/catalog');
const { scan } = require('../lib/usages');
const { required } = require('../lib/plural');
const { lacking, differences } = require('../lib/text');
const { copyMissing, fromClipboard, plan, apply } = require('../lib/agent');

test('CLDR categories', () => {
	assert.deepStrictEqual(required('en-US'), ['one', 'other']);
	assert.deepStrictEqual(required('ru'), ['one', 'few', 'many', 'other']);
	assert.deepStrictEqual(required('ar').length, 6);
	assert.deepStrictEqual(required('ja'), ['other']);
	assert.deepStrictEqual(lacking({ value: '{n, plural, one {# x} other {# y}}' }, 'ru', 'icu'), ['few', 'many']);
	assert.strictEqual(differences({ value: 'Hi {name}' }, { value: 'Hallo {nom}' }, 'icu'), 'missing {name}; unexpected {nom}');
	assert.strictEqual(differences({ value: '%1$s of %2$d' }, { value: '%2$d: %1$s' }, 'printf'), '');
});

test('setups are detected from paths', () => {
	const files = ['src/locales/en/common.json', 'src/locales/de/common.json', 'app/src/main/res/values/strings.xml', 'app/src/main/res/values-pt-rBR/strings.xml',
		'ios/en.lproj/Localizable.strings', 'lib/l10n/app_en.arb', 'config/locales/devise.de.yml', 'package.json', 'messages/schema.json', 'po/de.po'];
	const ids = group(files).map(catalog => `${catalog.kind} ${catalog.source} ${[...catalog.files.keys()]}`);
	assert.strictEqual(ids.length, 6);
	assert.ok(ids.includes('android en en,pt-BR'));
	assert.strictEqual(classify('src/data/en.json'), undefined);
});

test('keys in code, dynamic prefixes and unknown expressions', () => {
	const found = scan('a.tsx', 't("a.b"); t(`menu.${x}`); i18n.t(\'c.\' + y); <FormattedMessage id="d.e" />; intl.formatMessage({ id: "f" }); format("no"); set("no")');
	assert.deepStrictEqual(found.uses.map(use => use.key), ['a.b', 'f', 'd.e']);
	assert.deepStrictEqual(found.prefixes.map(item => item.prefix), ['menu.', 'c.']);
	assert.strictEqual(found.unknown.size, 0);
	assert.ok(scan('a.ts', 't(item.label)').unknown.has('json'));
	assert.strictEqual(scan('M.kt', 'getString(R.string.pay)').uses[0].key, 'pay');
});

const texts = new Map([
	['locales/en.json', '{\n\t"title": "Checkout",\n\t"hello": "Hello {{name}}",\n\t"menu": {\n\t\t"home": "Home"\n\t},\n\t"old": "Old",\n\t"items_one": "{{count}} item",\n\t"items_other": "{{count}} items"\n}\n'],
	['locales/de.json', '{\n\t"title": "Checkout",\n\t"hello": "Hallo {{nom}}"\n}\n'],
	['locales/ru.json', '{\n\t"title": "Касса"\n}\n'],
]);
const make = () => build(group([...texts.keys()])[0], texts, 'i18next');

test('problems: missing on the source line, placeholders, same text, unused with its rule', () => {
	const reached = reach([scan('a.ts', 't("title"); t("hello"); t(`menu.${x}`); t("items")')]);
	const found = problems(make(), reached);
	const said = found.map(problem => `${problem.severity} ${problem.file.slice(8)}:${problem.line} ${problem.message}`);
	assert.ok(said.includes('warning en.json:4 menu.home: missing in de, ru.'));
	assert.ok(said.includes('warning de.json:2 hello: placeholders differ from en: missing {{name}}; unexpected {{nom}}.'));
	assert.ok(said.includes('hint de.json:1 title: same text as en.'));
	assert.deepStrictEqual(found.filter(problem => problem.code === 'unused').map(problem => problem.message), ['Unused: no call names old and no dynamic key prefix (menu.*) reaches it.']);
	assert.strictEqual(problems(make(), reach([scan('a.ts', 't("title"); t(x)')])).filter(problem => problem.code === 'unused').length, 0);
});

test('unknown key in code', () => {
	const [use, prefix, known] = scan('a.ts', 't("nope.key"); t("menu"); t("title")').uses;
	assert.deepStrictEqual([use, prefix, known].map(item => unknownKey([make()], item, false)), [true, false, false]);
});

test('copy for an agent, then paste with validation', () => {
	const catalog = make();
	const { text, count } = copyMissing([catalog], () => 'a.ts:1');
	assert.strictEqual(count, 7);
	const data = JSON.parse(text);
	const ru = data.catalogs[catalog.id].ru;
	assert.deepStrictEqual(Object.keys(ru.items.translation), ['one', 'few', 'many', 'other']);
	assert.deepStrictEqual(ru.hello.placeholders, ['{{name}}']);
	ru.hello.translation = 'Привет {{name}}';
	ru.items.translation = { one: '{{count}} а', few: '{{count}} б', many: '{{count}} в', other: '{{count}} г' };
	ru['menu.home'].translation = 'Дом';
	ru.old.translation = 'Старое {{x}}';
	const planned = plan([catalog], fromClipboard(`\`\`\`json\n${JSON.stringify(data)}\n\`\`\``));
	assert.strictEqual(planned.accepted, 3);
	assert.ok(planned.rejected.some(line => line.startsWith('ru old: unexpected {{x}}')));
	const out = apply(texts.get('locales/ru.json'), planned.files.get('locales/ru.json'));
	assert.deepStrictEqual(Object.keys(JSON.parse(out)), ['title', 'hello', 'menu', 'items_one', 'items_few', 'items_many', 'items_other']);
	assert.throws(() => fromClipboard('nothing'), /JSON/);
});
