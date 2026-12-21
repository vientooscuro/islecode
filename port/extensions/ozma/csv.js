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
	const date = new Date(value ?? NaN);
	if (Number.isNaN(date.getTime())) return 'Invalid date';
	// Array elements use Moment.toString() in English. UTC instants keep their zone.
	if (lang === undefined) {
		if (type !== 'datetime') return date.toString().split(' (', 1)[0];
		const [weekday, day, month, year, time] = date.toUTCString().split(' ');
		return `${weekday.slice(0, 3)} ${month} ${day} ${year} ${time} GMT+0000`;
	}
	const y = String(date.getFullYear()).padStart(4, '0'), m = pad(date.getMonth() + 1), d = pad(date.getDate());
	const day = lang === 'en' ? `${m}/${d}/${y}` : ['es', 'fr', 'pt'].includes(lang) ? `${d}/${m}/${y}` :
		['zh', 'ja'].includes(lang) ? `${y}/${m}/${d}` : `${d}.${m}.${y}`;
	if (type === 'date') return day;
	const hour = date.getHours(), minute = pad(date.getMinutes());
	if (lang === 'en') return `${day} ${hour % 12 || 12}:${minute} ${hour < 12 ? 'AM' : 'PM'}`;
	return `${day} ${lang === 'ru' || lang === 'es' ? hour : pad(hour)}:${minute}`;
}

function intervalText(value, inArray = false) {
	let months = 0, days = 0, ms = Number(value);
	if (!Number.isFinite(ms)) {
		const span = /^([+-])?(?:(\d+)[. ])?(\d+):(\d+)(?::(\d+(?:\.\d+)?))?$/.exec(value);
		const iso = /^([+-])?P(?:([+-]?[\d.,]+)Y)?(?:([+-]?[\d.,]+)M)?(?:([+-]?[\d.,]+)W)?(?:([+-]?[\d.,]+)D)?(?:T(?:([+-]?[\d.,]+)H)?(?:([+-]?[\d.,]+)M)?(?:([+-]?[\d.,]+)S)?)?$/.exec(value);
		if (!span && !iso) return inArray ? 'P0D' : String(value);
		const sign = (span ?? iso)[1] === '-' ? -1 : 1;
		const parts = span ? [0, 0, 0, ...span.slice(2)] : iso.slice(2);
		const [y, mo, w, d, h, m, s] = parts.map(n => n ? sign * Number(n.replace(',', '.')) : 0);
		months = y * 12 + mo;
		days = w * 7 + d;
		ms = h * 3600000 + m * 60000 + (span ? Math.round(s * 1000) : s * 1000);
	}
	// Moment converts calendar months via the 400-year Gregorian cycle for scalar intervals.
	const total = Math.floor((days + Math.round(months * 146097 / 4800)) * 86400000) + ms;
	if (!inArray) return String(total);
	// Duration.toString() retains calendar units, days and elapsed time separately.
	if (!total) return 'P0D';
	const part = (n, unit) => n ? n * Math.sign(total) + unit : '';
	const calendar = part(Math.trunc(months / 12), 'Y') + part(months % 12, 'M') + part(days, 'D');
	const time = part(Math.trunc(ms / 3600000), 'H') + part(Math.trunc(ms / 60000) % 60, 'M') +
		part(Number((ms / 1000 % 60).toFixed(3)), 'S');
	return (total < 0 ? '-P' : 'P') + calendar + (time ? 'T' + time : '');
}

// src/user_views/combined.ts::valueToPunnedText and src/values.ts::valueToText.
// The export calls formatValue without the screen's cell mappings or number formats.
function formatValue(cell, valueType, lang) {
	const type = valueType?.type;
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
		const subtype = valueType?.subtype?.type;
		const temporal = ['date', 'datetime', 'localdatetime', 'interval'].includes(subtype);
		const parts = temporal ? [] : value;
		let remaining = MAX_BYTES / 2 - value.length + 1;
		for (let item of value) {
			if (temporal) {
				item = subtype === 'interval' ? intervalText(item, true) : dateText(subtype, item);
				parts.push(item);
			}
			if (typeof item === 'string') remaining -= item.length;
			if (remaining < 0) throw tooLarge();
		}
		return parts.join(',');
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
			field(formatValue(values[i], columns[i].valueType, lang), i < values.length - 1);
		}
		write(10);
	}
	return size === bytes.length ? bytes : bytes.slice(0, size);
}

module.exports = { encodeCsv };
