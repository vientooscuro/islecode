'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { group, classify, absent } = require('../lib/detect');
const { build, problems, reach, unknownKey } = require('../lib/catalog');
const { scan, summary } = require('../lib/usages');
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

test('prototype names survive the round trip', () => {
	const files = new Map([['locales/en.json', '{"__proto__":"A","constructor":"B","toString":"C"}'], ['locales/de.json', '{}']]);
	const catalog = build(group([...files.keys()])[0], files, 'i18next');
	const one = JSON.parse(copyMissing([catalog], undefined, 1).text);
	assert.strictEqual(Object.values(one.catalogs).flatMap(locales => Object.values(locales)).flatMap(Object.keys).length, 1);
	assert.ok(one.omitted > 0, 'the answer says that more is missing');
	const data = JSON.parse(copyMissing([catalog]).text);
	const de = data.catalogs[catalog.id].de;
	assert.deepStrictEqual(Object.keys(de), ['__proto__', 'constructor', 'toString']);
	for (const item of Object.values(de)) {
		item.translation = 'x';
	}
	assert.strictEqual(plan([catalog], fromClipboard(JSON.stringify(data))).accepted, 3);
	assert.strictEqual({}.translation, undefined);
});

test('a translation cannot drop escaping or a format, nor add a conversion', () => {
	const differ = (source, target, syntax) => differences({ value: source }, { value: target }, syntax);
	assert.strictEqual(differ('Hi {{name}}', 'Hallo {{- name}}', 'i18next'), 'missing {{name}}; unexpected {{- name}}');
	assert.strictEqual(differ('{{v, number}}', '{{v}}', 'i18next'), 'missing {{v, number}}; unexpected {{v}}');
	assert.strictEqual(differ('%s', '%s %n', 'printf'), 'unexpected %2$n');
	assert.strictEqual(differ('%s', '%s %C', 'printf'), 'unexpected %2$C');
	assert.strictEqual(differ('%d', '%*d', 'printf'), 'missing %1$d; unexpected %1$*, %2$d');
	assert.strictEqual(differ('%1$d', '%1$*2$d', 'printf'), 'unexpected %2$*');
	assert.strictEqual(differ('%s', '%s %k', 'printf'), 'unexpected %k');
	assert.strictEqual(differ('%y', 'am %y', 'printf'), '');
	assert.strictEqual(differ('100%%', '50% more, 100%%', 'printf').includes('%m'), false);
});

test('a locale without a namespace file is one warning for that file', () => {
	const files = new Map([['locales/en/a.json', '{"x":"1","y":"2"}'], ['locales/en/b.json', '{"z":"3"}'], ['locales/de/a.json', '{"x":"1","y":"2"}']]);
	const groups = group([...files.keys()]);
	const lacking = absent(groups);
	const found = problems({ ...build(groups[1], files), absent: lacking.get(groups[1].id) });
	assert.deepStrictEqual(found.map(item => item.message), ['No b.json in de.']);
	assert.strictEqual(lacking.has(groups[0].id), false);
	assert.strictEqual(classify('locales/en/a\'); x.json').namespace, undefined);
});

test('i18next tokens are read whole, and any other opening refuses', () => {
	const differ = (source, target) => differences({ value: source }, { value: target }, 'i18next');
	assert.strictEqual(differ('{{ name }}', '{{name}}'), '');
	assert.strictEqual(differ('{{v,number}}', '{{ v , number }}'), '');
	const long = `{{ user.${'a'.repeat(300)} }}`;
	assert.strictEqual(differ(long, long), '');
	for (const bad of ['{{name}} {{', '{{name}} {{a-b}}', '{{name}} {{}}', '{{name}} {{ x y }}', `{{name}} {{${' '.repeat(200)}- other}}`, '{{{name}}', '{{ - name}}']) {
		assert.notStrictEqual(differ('{{name}}', bad), '', bad);
	}
});

test('printf specifications of any size, and lengths that differ', () => {
	const differ = (source, target) => differences({ value: source }, { value: target }, 'printf');
	for (const bad of ['%99999n', '%1000$n', '%------n', '%000000000k', '%123456', '%.99999!', '%1$', '% %n%s']) {
		assert.notStrictEqual(differ('x', bad), '', bad);
	}
	assert.strictEqual(differ('%d', '%ld'), 'missing %1$d; unexpected %1$ld');
	assert.notStrictEqual(differ('%lu', '%llu'), '');
	assert.strictEqual(differ('%i %lf %qd', '%d %f %lld'), '');
	assert.strictEqual(differ('50% more', '50 % mehr, 100%.'), '');
	assert.strictEqual(differ('%% %5.2f', '%%%.1f'), '');
	const plural = { value: '%ld files', forms: { one: '%ld file', other: '%ld files' } };
	assert.strictEqual(differences(plural, { value: '%ld Dateien', forms: { one: 'eine Datei', other: '%ld Dateien' } }, 'printf'), '');
	assert.notStrictEqual(differences(plural, { value: '%d', forms: { one: 'x', other: '%d' } }, 'printf'), '');
	const many = '%'.repeat(100_001) + '-'.repeat(100_000);
	const before = Date.now();
	differ(many, many);
	assert.ok(Date.now() - before < 1000);
});

test('completion offers only keys that can be written there', () => {
	const { completable } = require('../lib/extract');
	assert.deepStrictEqual(['ok_1', 'a.b', 'a-b', 'x()'].map(key => completable(key, 'arb')), [true, false, false, false]);
	assert.strictEqual(completable('pay);x', 'android'), false);
	assert.deepStrictEqual(['`', '\''].map(quote => completable('a.${b}', 'json', quote)), [false, true]);
});

test('the scan of a source file is kept without the text of the file', () => {
	const { heapStats } = require('bun:jsc');
	const used = () => {
		Bun.gc(true);
		return heapStats().heapSize;
	};
	const before = used();
	const kept = Array.from({ length: 40 }, (_, i) => summary('a.ts', `// ${'x'.repeat(200_000)}${i}\n  t('menu.open'); const labelKey = 'menu.close';\n`));
	const { key, line, column } = kept[0].uses[0];
	assert.deepStrictEqual({ key, line, column }, { key: 'menu.open', line: 1, column: 5 });
	assert.ok(kept[0].literals.includes('menu.close'));
	assert.ok(used() - before < 4_000_000);
});
