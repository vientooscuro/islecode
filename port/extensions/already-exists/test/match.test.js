'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { entries, compare, nameKey } = require('../lib/match');
const { included, languageOf } = require('../lib/rules');

const read = (file, text) => entries(text, file, languageOf(file));
const one = (file, text) => {
	const found = read(file, text);
	assert.equal(found.length, 1, `${file}: ${JSON.stringify(found.map(e => e.name))}`);
	return found[0];
};

// Each pair: a function, and the same one under other names.
const PAIRS = {
	ts: ['export function formatPrice(cents: number, currency: string): string {\n\tconst whole = (cents / 100).toFixed(2);\n\treturn currency.toUpperCase() + " " + whole.padStart(8);\n}\n',
		'export const showAmount = (value: number, code: string): string => {\n\tconst text = (value / 100).toFixed(2);\n\treturn code.toUpperCase() + " " + text.padStart(8);\n};\n'],
	py: ['def format_price(cents, currency):\n    """Doc."""\n    whole = round(cents / 100, 2)\n    text = str(whole).rjust(8)\n    return currency.upper() + " " + text\n',
		'def show_amount(value, code):\n    """Doc."""\n    number = round(value / 100, 2)\n    shown = str(number).rjust(8)\n    return code.upper() + " " + shown\n'],
	rs: ['pub fn format_price(cents: u64, currency: &str) -> String {\n    let whole = cents as f64 / 100.0;\n    format!("{} {:8.2}", currency.to_uppercase(), whole)\n}\n',
		'fn show_amount(value: u64, code: &\'static str) -> String {\n    let number = value as f64 / 100.0;\n    format!("{} {:8.2}", code.to_uppercase(), number)\n}\n'],
	go: ['func FormatPrice(cents int, currency string) string {\n\twhole := float64(cents) / 100\n\treturn fmt.Sprintf("%s %8.2f", strings.ToUpper(currency), whole)\n}\n',
		'func showAmount(value int, code string) string {\n\tnumber := float64(value) / 100\n\treturn fmt.Sprintf("%s %8.2f", strings.ToUpper(code), number)\n}\n'],
	swift: ['func formatPrice(cents: Int, currency: String) -> String {\n    let whole = Double(cents) / 100\n    return currency.uppercased() + " " + String(format: "%8.2f", whole)\n}\n',
		'private func showAmount(_ value: Int, currency code: String) -> String {\n    let number = Double(value) / 100\n    return code.uppercased() + " " + String(format: "%8.2f", number)\n}\n'],
	kt: ['fun formatPrice(cents: Long, currency: String): String {\n    val whole = cents.toDouble() / 100\n    return currency.uppercase() + " " + "%8.2f".format(whole)\n}\n',
		'fun showAmount(value: Long, code: String): String {\n    val number = value.toDouble() / 100\n    return code.uppercase() + " " + "%8.2f".format(number)\n}\n'],
	java: ['class Money {\n  static String formatPrice(long cents, String currency) {\n    double whole = cents / 100.0;\n    return currency.toUpperCase() + " " + String.format("%8.2f", whole);\n  }\n}\n',
		'class Sums {\n  public String showAmount(long value, String code) {\n    double number = value / 100.0;\n    return code.toUpperCase() + " " + String.format("%8.2f", number);\n  }\n}\n'],
};

for (const [extension, [first, second]] of Object.entries(PAIRS)) {
	test(`a copy with other names is found (${extension})`, () => {
		const functions = text => read(`src/a.${extension}`, text).filter(e => e.kind === 'function');
		const [a] = functions(first);
		const [b] = functions(second).map(e => ({ ...e, path: `src/b.${extension}` }));
		assert.equal(a.arity, 2);
		const result = compare(b, a);
		assert.ok(result, `${a.exact} ${b.exact}`);
		assert.ok(result.how === 'same' || result.similarity > 0.7, JSON.stringify(result));
	});
}

const TOTAL = `export function total(lines: Line[], rate: number) {
	let sum = 0;
	for (const line of lines) {
		if (line.hidden) {
			continue;
		}
		sum += line.price.times(line.count).toNumber();
	}
	const tax = Math.round(sum * rate);
	return formatMoney(sum + tax, "EUR");
}
`;

test('a near copy reports its similarity, not a hundred', () => {
	const edited = TOTAL.replace('total(', 'basketSum(').replace('return formatMoney', 'log.debug(tax);\n\treturn formatMoney');
	const result = compare(one('src/b.ts', edited), one('src/a.ts', TOTAL));
	assert.equal(result.how, 'near');
	assert.ok(result.similarity >= 0.7 && result.similarity < 1, String(result.similarity));
});

test('the same shape that calls other things is not a copy', () => {
	const other = TOTAL.replace('total(', 'weight(').replace(/price/g, 'mass').replace('hidden', 'virtual').replace('times', 'scale').replace('toNumber', 'grams').replace('round', 'ceil').replace('formatMoney', 'formatMass').replace('"EUR"', '"kg"');
	assert.equal(compare(one('src/b.ts', other), one('src/a.ts', TOTAL)), undefined);
});

test('names with the same words are a hint only', () => {
	assert.equal(nameKey('formatPrice'), nameKey('price_format'));
	assert.equal(nameKey('PriceFormat'), nameKey('formatPrice'));
	const a = one('src/a.ts', 'function formatPrice(cents) { return money.format(cents); }');
	const b = one('src/b.ts', 'function priceFormat(value) { return `${value} EUR`; }');
	assert.equal(compare(b, a).how, 'name');
	assert.equal(read('src/c.ts', 'function getValue(x) { return x; }\nfunction main(a) { return a; }\n').length, 0);
});

test('constants and types are compared by their entries', () => {
	const a = one('src/a.ts', 'export const STATUS = { open: "Open", done: "Done", held: "On hold" };');
	const b = one('src/b.ts', 'const LABELS = {\n\theld: "On hold",\n\topen: "Open",\n\tdone: "Done",\n};');
	assert.equal(compare(b, a).how, 'entries');
	const c = one('src/c.ts', 'const OTHER = { up: "Up", down: "Down", left: "Left" };');
	assert.equal(compare(c, a), undefined);
	const bytes = (name, last) => one(`src/${name}.rs`, `const ${name}: [u8; 9] = [1, 2, 3, 4, 5, 6, 7, 8, ${last}];`);
	assert.equal(compare(bytes('A', 9), bytes('B', 10)), undefined);
	const user = one('src/u.ts', 'interface User { id: string; name: string; email: string; age: number }');
	const person = one('src/p.ts', 'type Person = { id: string; name: string; email: string; age: number };');
	assert.equal(compare(person, user).how, 'fields');
});

test('what is expected twice is left out', () => {
	for (const file of ['src/a.test.ts', 'tests/a.py', 'pkg/a_test.go', 'vendor/x.js', 'api/a.pb.go', 'types/a.d.ts', 'AppTests/A.swift', 'a.md']) {
		assert.equal(included(file), false, file);
	}
	const body = 'let whole = self.cents as f64 / 100.0; format!("{} {:8.2}", self.currency.to_uppercase(), whole)';
	assert.deepEqual(read('src/a.rs', `impl Display for Money { fn show_price(&self) -> String { ${body} } }\n#[cfg(test)]\nmod tests { fn show_price() -> String { ${body} } }\n`), []);
	assert.deepEqual(read('src/a.java', 'class A { @Override public String showPrice(long c) { return String.format("%8.2f", c / 100.0) + " EUR"; } }').filter(e => e.kind === 'function'), []);
	assert.deepEqual(read('src/a.ts', '// @generated\n').length, 0);
});

test('overloads in one file are not duplicates of each other', () => {
	const [a, b] = read('src/a.kt', 'fun formatPrice(c: Long): String { return "%8.2f".format(c.toDouble() / 100).trim() }\nfun formatPrice(c: Int): String { return "%8.2f".format(c.toDouble() / 100).trim() }\n');
	assert.equal(compare(b, a), undefined);
});

test('text that looks like code does not break the tokens', () => {
	const found = read('src/a.tsx', "const re = /[\"'`{]/g;\nexport function Note() { return <p>Don't {`a ${'}'} b`}</p>; }\nexport function afterwards(one, two) { return one.map(x => x.id).concat(two).join(2).trim(); }\n");
	assert.ok(found.some(e => e.name === 'afterwards'), JSON.stringify(found.map(e => e.name)));
});

test('an indexed declaration does not keep the text of its file in memory', () => {
	const { heapStats } = require('bun:jsc');
	const body = 'const total = prices.map(price => price * rate).filter(price => price > limit).reduce((sum, price) => sum + price, 0); return total / prices.length;';
	const used = () => {
		Bun.gc(true);
		return heapStats().heapSize;
	};
	const before = used();
	const kept = Array.from({ length: 40 }, (_, i) => entries(`// ${'x'.repeat(200_000)}${i}\nfunction averagePrice${i}(prices, rate, limit) { ${body} }\n`, `${i}.js`, languageOf('a.js')));
	assert.strictEqual(kept.flat().length, 40);
	assert.ok(used() - before < 4_000_000);
});
