'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { encodeCsv } = require('../csv');

function table(types, ...rows) {
	const columns = types.map(type => ({ name: type, valueType: { type } }));
	return { info: { columns }, result: { rows: rows.map(values => ({ values })) } };
}

const text = (view, language) => Buffer.from(encodeCsv(view, language)).toString('utf16le');

test('Ozma CSV keeps source positions for separators, including a skipped last column', () => {
	const view = table(['a', 'b', 'c', 'd', 'e', 'f'],
		[{}, { value: 'α\t"🎨"\n' }, {}, { value: 3 }, { value: false }, { value: 'omit' }],
		[{}, { value: 'β' }, {}, {}, { value: null }, {}]);
	view.result.attributes = { csv_column_name: 'Default' };
	view.result.columnAttributes = [
		{ csv_skip: true }, { csv_column_name: 'A"B', visible: false }, { csv_skip: true },
		{ csv_column_name: null }, { csv_column_name: 0 }, { csv_skip: true },
	];
	const bytes = encodeCsv(view);
	assert.ok(bytes instanceof Uint8Array);
	assert.equal(bytes.buffer.byteLength, bytes.byteLength);
	assert.deepEqual(Buffer.from(bytes), Buffer.from(
		'\ufeff"A""B"\t"Default"\t"e"\t\n"α\t""🎨""\n"\t"3"\t"false"\t\n"β"\t""\t""\t\n', 'utf16le'));
});

test('empty selections keep the header and skipped columns leave empty lines', () => {
	const view = table(['a', 'b']);
	view.result.columnAttributes = [{ csv_column_name: '' }];
	assert.equal(text(view), '\ufeff""\t"b"\n');
	view.result.columnAttributes = [{ csv_skip: true }, { csv_skip: true }];
	view.result.rows = [{ values: [{}, {}] }];
	assert.equal(text(view), '\ufeff\n\n');
});

test('puns and edits take precedence, JSON retains key order and arrays use string coercion', () => {
	const view = table(['int', 'int', 'decimal', 'json', 'array', 'bool'],
		[{ value: 1, pun: 'Ref' }, { value: 2, pun: '' }, { value: '-12.300' },
			{ value: { z: 1, a: '2' } }, { value: ['x', null, 4] }, { value: false }],
		[{ value: 3, pun: null }, { value: 4, rawValue: null }, { value: 1, rawValue: '1.20' },
			{ value: 'plain' }, { value: [] }, { value: true, pun: 0 }]);
	assert.equal(text(view), '\ufeff"int"\t"int"\t"decimal"\t"json"\t"array"\t"bool"\n' +
		'"Ref"\t""\t"-12.300"\t"{""z"":1,""a"":""2""}"\t"x,,4"\t"false"\n' +
		'"3"\t""\t"1.20"\t"plain"\t""\t"0"\n');
});

test('dates and local times follow the view language, instants use the machine time zone', () => {
	const instant = new Date(2026, 5, 10, 12, 30, 59).toISOString();
	const view = table(['date', 'datetime', 'localdatetime'],
		[{ value: '2026-06-10' }, { value: instant }, { value: '2026-06-10T00:05:32' }]);
	view.result.columnAttributes = [{}, { show_seconds: true }];
	const header = '\ufeff"date"\t"datetime"\t"localdatetime"\n';
	assert.equal(text(view), header + '"06/10/2026"\t"06/10/2026 12:30 PM"\t"06/10/2026 12:05 AM"\n');
	assert.equal(text(view, 'ru-RU'), header + '"10.06.2026"\t"10.06.2026 12:30"\t"10.06.2026 0:05"\n');
	assert.equal(text(view, 'es'), header + '"10/06/2026"\t"10/06/2026 12:30"\t"10/06/2026 0:05"\n');
});

test('temporal arrays use Moment string coercion with UTC instants, local dates and ISO durations', () => {
	const view = table(['date', 'datetime', 'localdatetime', 'interval'], [
		{ value: ['2026-06-10'] },
		{ value: ['2026-06-10T12:30:59Z', '2026-06-10T00:10:00+02:00'] },
		{ value: ['2026-06-10T00:05:32'] },
		{ value: ['P1W', 'P13M', '-00:00:00.250', 'P1DT2H3M4.500S', 123, 0] },
	]);
	for (const column of view.info.columns) column.valueType = { type: 'array', subtype: column.valueType };
	const zone = new Date(2026, 5, 10).toString().match(/GMT[+-]\d{4}/)[0];
	assert.equal(text(view, 'ru'), '\ufeff"date"\t"datetime"\t"localdatetime"\t"interval"\n' +
		`"Wed Jun 10 2026 00:00:00 ${zone}"\t"Wed Jun 10 2026 12:30:59 GMT+0000,Tue Jun 09 2026 22:10:00 GMT+0000"\t` +
		`"Wed Jun 10 2026 00:05:32 ${zone}"\t"P7D,P1Y1M,-PT0.25S,P1DT2H3M4.5S,PT0.123S,P0D"\n`);
});

test('intervals are milliseconds', () => {
	const view = table(['interval'], [{ value: 'P1DT2H3M4.5S' }], [{ value: '-00:00:00.250' }], [{ value: 123 }]);
	assert.equal(text(view), '\ufeff"interval"\n"93784500"\n"-250"\n"123"\n');
});

test('formula protection covers column names, text and puns but preserves negative numbers', () => {
	const view = table(['=1', 'b'], [{ value: '  +1+2' }, { value: 3, pun: '\t@A1' }],
		[{ value: '-1+2' }, { value: '-1.25e-4' }], [{ value: -3.4 }, { value: '\r\n=2' }]);
	view.result.columnAttributes = [{}, { csv_column_name: '+2' }];
	assert.equal(text(view), `\ufeff"'=1"\t"'+2"\n"'  +1+2"\t"'\t@A1"\n"'-1+2"\t"-1.25e-4"\n"-3.4"\t"'\r\n=2"\n`);
});

test('the extra lookahead row is rejected instead of truncating an export', () => {
	const view = table([]);
	view.result.rows = Array(10000).fill({ values: [] });
	assert.equal(encodeCsv(view).byteLength, 20004);
	view.result.rows.push({ values: [] });
	assert.throws(() => encodeCsv(view), { name: 'RangeError', message: 'Too many entries to export' });
});

test('32 MiB includes the BOM, quotes, escaped quotes and final newline', () => {
	const view = table(['x']);
	const value = 'a'.repeat(4093);
	view.result.rows = Array(4096).fill({ values: [{ value }] });
	// The BOM and header take the first five UTF-16 units of the last row's budget.
	view.result.rows[4095] = { values: [{ value: value.slice(5) }] };
	assert.equal(encodeCsv(view).byteLength, 32 * 1024 * 1024);
	view.result.rows[4095].values[0].value = value.slice(6) + '"';
	assert.throws(() => encodeCsv(view), { name: 'RangeError', message: 'CSV export exceeds 32 MiB.' });
});
