'use strict';

// OzmaCRM src/components/UserViewCommon.vue::exportToCsv and src/utils.ts::csvCell.
const MAX_BYTES = 32 * 1024 * 1024;
const tooLarge = () => new RangeError('CSV export exceeds 32 MiB.');
const formula = /^[\s\x00-\x1f\x7f]*[=+@＝＋＠－-]/;
const negativeNumber = /^-(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:e[+-]?\d+)?$/i;
const pad = n => String(n).padStart(2, '0');

function dateText(type, value, lang) {
	// Moment parses date and localdatetime in local time, and datetime in UTC.
	if (type === 'date') value += 'T00:00:00';
	if (type === 'datetime' && !/(Z|[+-]\d\d:?\d\d)$/i.test(value)) value += 'Z';
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return 'Invalid date';
	const y = String(date.getFullYear()).padStart(4, '0'), m = pad(date.getMonth() + 1), d = pad(date.getDate());
	const day = lang === 'en' ? `${m}/${d}/${y}` : ['es', 'fr', 'pt'].includes(lang) ? `${d}/${m}/${y}` :
		['zh', 'ja'].includes(lang) ? `${y}/${m}/${d}` : `${d}.${m}.${y}`;
	if (type === 'date') return day;
	const hour = date.getHours(), minute = pad(date.getMinutes());
	return lang === 'en' ? `${day} ${hour % 12 || 12}:${minute} ${hour < 12 ? 'AM' : 'PM'}` : `${day} ${pad(hour)}:${minute}`;
}

function intervalText(value) {
	if (Number.isFinite(Number(value))) return String(Number(value));
	const span = /^([+-])?(?:(\d+)\.)?(\d+):(\d+)(?::(\d+(?:\.\d+)?))?$/.exec(value);
	const iso = /^([+-])?P(?:([+-]?[\d.]+)Y)?(?:([+-]?[\d.]+)M)?(?:([+-]?[\d.]+)W)?(?:([+-]?[\d.]+)D)?(?:T(?:([+-]?[\d.]+)H)?(?:([+-]?[\d.]+)M)?(?:([+-]?[\d.]+)S)?)?$/.exec(value);
	if (!span && !iso) return String(value);
	// Moment's asMilliseconds converts calendar months via the 400-year Gregorian cycle.
	const [, sign, years, months, weeks, days, hours, minutes, seconds] =
		(span ? [null, span[1], 0, 0, 0, ...span.slice(2)] : iso).map(n => n || 0);
	const count = Math.round((years * 12 + Number(months)) * 146097 / 4800) + weeks * 7 + Number(days);
	return String((sign === '-' ? -1 : 1) * (count * 86400000 + hours * 3600000 + minutes * 60000 + seconds * 1000));
}

// src/user_views/combined.ts::valueToPunnedText and src/values.ts::valueToText.
// The export calls formatValue without the screen's cell mappings or number formats.
function formatValue(cell, type, lang) {
	if (cell?.pun != null) return String(cell.pun);
	const edited = cell && 'rawValue' in cell;
	const value = edited ? cell.rawValue : cell?.value;
	if (value == null || value === '') return '';
	if (edited && typeof value === 'string') return value;
	if (type === 'date' || type === 'datetime' || type === 'localdatetime') return dateText(type, value, lang);
	if (type === 'interval') return intervalText(value);
	if (type === 'json' && typeof value !== 'string') {
		// Bound the temporary JSON string too, before stringifying a large nested cell.
		let remaining = MAX_BYTES / 2;
		return JSON.stringify(value, function (key, item) {
			remaining -= (Array.isArray(this) ? 0 : key.length) + (typeof item === 'string' ? item.length + 2 : 1);
			if (remaining < 0) throw tooLarge();
			return item;
		});
	}
	if (Array.isArray(value)) {
		let remaining = MAX_BYTES / 2 - value.length + 1;
		for (const item of value) {
			if (typeof item === 'string') remaining -= item.length;
			if (remaining < 0) throw tooLarge();
		}
	}
	return String(value);
}

function encodeCsv(view, language = 'en') {
	const { columns } = view.info;
	const { rows = [], columnAttributes, attributes } = view.result;
	if (rows.length > 10000) throw new RangeError('Too many entries to export');
	const lang = language.toLowerCase().split(/[-_]/, 1)[0];
	let bytes = new Uint8Array(4096), size = 0;
	function write(unit) {
		if (size === bytes.length) {
			if (size === MAX_BYTES) throw tooLarge();
			const next = new Uint8Array(size * 2);
			next.set(bytes);
			bytes = next;
		}
		bytes[size++] = unit;
		bytes[size++] = unit >>> 8;
	}
	function field(text, tab) {
		if (text.length > (MAX_BYTES - size) / 2) throw tooLarge();
		write(34);
		// Quoting a CSV cell does not disable spreadsheet formula evaluation.
		if (formula.test(text) && !negativeNumber.test(text)) write(39);
		for (let i = 0; i < text.length; i++) {
			const unit = text.charCodeAt(i);
			if (unit === 34) write(34);
			write(unit);
		}
		write(34);
		if (tab) write(9);
	}

	write(0xfeff);
	const indices = [];
	for (const [i, column] of columns.entries()) {
		const attrs = columnAttributes?.[i];
		if (attrs?.csv_skip) continue;
		const name = attrs?.csv_column_name ?? attributes?.csv_column_name;
		field(typeof name === 'string' ? name : column.name ?? '', i < columns.length - 1);
		indices.push(i);
	}
	write(10);
	for (const { values } of rows) {
		for (const i of indices) {
			field(formatValue(values[i], columns[i].valueType?.type, lang), i < values.length - 1);
		}
		write(10);
	}
	return size === bytes.length ? bytes : bytes.slice(0, size);
}

module.exports = { encodeCsv };
