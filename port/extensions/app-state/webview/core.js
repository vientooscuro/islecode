'use strict';
// What both sides of App State run: the extension host (require) and the page (a nonce script that sets AppStateCore).
// Typed property list values ({ t, v }, see lib/plist.js) to previews, JSON and back, with the checks the host repeats
// before it writes; and the page's pure helpers: the rows of a value tree, sorting, filtering and the virtual window.
// Pure and synchronous; nothing here touches the DOM, the vscode API or a file.
(function (root, factory) {
	if (typeof module === 'object' && module.exports) module.exports = factory();
	else root.AppStateCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
	const TYPES = ['string', 'integer', 'real', 'bool', 'date', 'data', 'array', 'dict'];
	const LABELS = { string: 'String', integer: 'Integer', real: 'Real', bool: 'Boolean', date: 'Date', data: 'Data', array: 'Array', dict: 'Dictionary' };
	const SCALARS = new Set(['string', 'integer', 'real', 'bool', 'date', 'data']);
	const INT64_MIN = -(2n ** 63n);
	const UINT64_MAX = 2n ** 64n - 1n;
	const PREVIEW = 200;
	const SPECIAL = new Set(['$date', '$data', '$int', '$real', '$dict']);
	const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
	const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/;

	const byteCount = base64 => {
		const clean = base64.replace(/=+$/, '');
		return Math.floor((clean.length * 3) / 4);
	};
	const hexOf = (base64, limit = Infinity) => {
		const binary = atob(base64);
		let hex = '';
		for (let index = 0; index < binary.length && index < limit; index++) hex += binary.charCodeAt(index).toString(16).padStart(2, '0');
		return hex;
	};
	const base64OfHex = hex => {
		let binary = '';
		for (let index = 0; index < hex.length; index += 2) binary += String.fromCharCode(parseInt(hex.slice(index, index + 2), 16));
		return btoa(binary);
	};
	const oneLine = text => text.replace(/\r?\n/g, '\u23ce');
	const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

	/** One line for the table: at most PREVIEW characters. */
	function preview(value) {
		switch (value.t) {
			case 'string':
				return oneLine(value.v.length > PREVIEW ? value.v.slice(0, PREVIEW) + '\u2026' : value.v);
			case 'integer':
			case 'date':
				return value.v;
			case 'real':
				return String(value.v);
			case 'bool':
				return value.v ? 'true' : 'false';
			case 'data': {
				const bytes = byteCount(value.v);
				return `${plural(bytes, 'byte', 'bytes')}${bytes ? ': ' + hexOf(value.v, 32) : ''}${bytes > 32 ? '\u2026' : ''}`;
			}
			case 'array':
				return plural(value.v.length, 'item', 'items');
			case 'dict':
				return plural(value.v.length, 'key', 'keys');
		}
		return '';
	}

	const dictObject = pairs => {
		const object = Object.create(null);
		for (const [key, item] of pairs) object[key] = item;
		return object;
	};

	/** The value as plain JSON for Copy as JSON: a date as its ISO text, data as base64, a 64-bit integer as text. */
	function toPlain(value) {
		switch (value.t) {
			case 'integer': {
				const number = Number(value.v);
				return Number.isSafeInteger(number) ? number : value.v;
			}
			case 'real':
				return Number.isFinite(value.v) ? value.v : String(value.v);
			case 'array':
				return value.v.map(toPlain);
			case 'dict':
				return dictObject(value.v.map(([key, item]) => [key, toPlain(item)]));
			default:
				return value.v;
		}
	}

	/**
	 * The value as JSON to edit: a date is {"$date": "..."}, data {"$data": "base64"}, an integer beyond 2^53
	 * {"$int": "..."}, a real with no fraction {"$real": 2}, so `fromEditJson` gives back the same types. A dictionary
	 * that would read as one of those forms is wrapped in {"$dict": {...}}.
	 */
	function toEditJson(value) {
		switch (value.t) {
			case 'integer': {
				const number = Number(value.v);
				return Number.isSafeInteger(number) ? number : { $int: value.v };
			}
			case 'real':
				return Number.isFinite(value.v) && !Number.isInteger(value.v) ? value.v : { $real: Number.isFinite(value.v) ? value.v : String(value.v) };
			case 'date':
				return { $date: value.v };
			case 'data':
				return { $data: value.v };
			case 'array':
				return value.v.map(toEditJson);
			case 'dict': {
				const object = dictObject(value.v.map(([key, item]) => [key, toEditJson(item)]));
				return value.v.length === 1 && SPECIAL.has(value.v[0][0]) ? { $dict: object } : object;
			}
			default:
				return value.v;
		}
	}

	/** A date as plist text (second precision, UTC), or undefined. A date without a zone is UTC. */
	function parseDate(text) {
		const match = ISO_DATE.exec(String(text).trim());
		if (!match) return undefined;
		const [, year, month, day, hour = '00', minute = '00', second = '00', zone = 'Z'] = match;
		const offset = zone === 'Z' ? 'Z' : zone.replace(/^([+-]\d{2}):?(\d{2})$/, '$1:$2');
		const time = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}${offset}`);
		if (!Number.isFinite(time)) return undefined;
		const date = new Date(Math.floor(time / 1000) * 1000);
		// Date.parse rolls 2026-02-31 over to March; a date that does not exist is an error.
		if (zone === 'Z' && (date.getUTCDate() !== Number(day) || date.getUTCMonth() + 1 !== Number(month))) return undefined;
		return date.toISOString().replace('.000Z', 'Z');
	}

	function checkString(text, path) {
		// XML 1.0 has no form for these characters, so a plist cannot hold them.
		if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(text)) throw new Error(`${path}: a control character cannot be stored in a property list`);
		return text;
	}

	function checkInteger(text, path) {
		if (!/^[-+]?\d+$/.test(text)) throw new Error(`${path}: "${text}" is not an integer`);
		const number = BigInt(text);
		if (number < INT64_MIN || number > UINT64_MAX) throw new Error(`${path}: ${text} is out of the 64-bit range`);
		return number.toString();
	}

	const parseReal = inner => {
		if (typeof inner === 'number') return inner;
		if (typeof inner !== 'string') return undefined;
		if (/^[-+]?inf(inity)?$/i.test(inner)) return inner.startsWith('-') ? -Infinity : Infinity;
		if (/^nan$/i.test(inner)) return NaN;
		return /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(inner.trim()) ? Number(inner) : undefined;
	};

	/** The typed value of edited JSON (see `toEditJson`). Throws an Error naming the path of the first bad value. */
	function fromEditJson(json, path = 'value') {
		if (json === null) throw new Error(`${path}: null has no property list type`);
		switch (typeof json) {
			case 'string':
				return { t: 'string', v: checkString(json, path) };
			case 'boolean':
				return { t: 'bool', v: json };
			case 'number':
				if (!Number.isFinite(json)) throw new Error(`${path}: ${json} is not a number`);
				if (Number.isInteger(json)) {
					if (!Number.isSafeInteger(json)) throw new Error(`${path}: ${json} is beyond 2^53; write it as {"$int": "..."}`);
					return { t: 'integer', v: String(json) };
				}
				return { t: 'real', v: json };
			case 'object':
				break;
			default:
				throw new Error(`${path}: ${typeof json} has no property list type`);
		}
		if (Array.isArray(json)) return { t: 'array', v: json.map((item, index) => fromEditJson(item, `${path}[${index}]`)) };
		const keys = Object.keys(json);
		if (keys.length === 1 && SPECIAL.has(keys[0])) {
			const [key] = keys;
			const inner = json[key];
			switch (key) {
				case '$date': {
					const date = typeof inner === 'string' ? parseDate(inner) : undefined;
					if (!date) throw new Error(`${path}: $date takes an ISO 8601 date such as "2026-01-31T12:00:00Z"`);
					return { t: 'date', v: date };
				}
				case '$data':
					if (typeof inner !== 'string' || !BASE64.test(inner)) throw new Error(`${path}: $data takes base64 text`);
					return { t: 'data', v: inner };
				case '$int':
					if (typeof inner !== 'string' && !Number.isSafeInteger(inner)) throw new Error(`${path}: $int takes the integer as text`);
					return { t: 'integer', v: checkInteger(String(inner).trim(), path) };
				case '$real': {
					const number = parseReal(inner);
					if (number === undefined) throw new Error(`${path}: $real takes a number`);
					return { t: 'real', v: number };
				}
				case '$dict':
					if (!inner || typeof inner !== 'object' || Array.isArray(inner)) throw new Error(`${path}: $dict takes an object`);
					return { t: 'dict', v: Object.keys(inner).map(name => [checkString(name, path), fromEditJson(inner[name], `${path}.${name}`)]) };
			}
		}
		return { t: 'dict', v: keys.map(name => [checkString(name, path), fromEditJson(json[name], `${path}.${name}`)]) };
	}

	/** Parses the editor's JSON text: { value } or { error } with the reason. */
	function parseEditText(text) {
		let json;
		try {
			json = JSON.parse(text);
		} catch (error) {
			return { error: `Not valid JSON: ${error.message}` };
		}
		try {
			return { value: fromEditJson(json) };
		} catch (error) {
			return { error: error.message };
		}
	}

	/**
	 * The typed value of a scalar typed into the editor, or { error }. Data is hexadecimal, as `defaults write -data`
	 * takes it; a Boolean is true/false/yes/no/1/0; a date is ISO 8601 (UTC without a zone).
	 */
	function parseScalar(type, text) {
		text = String(text);
		try {
			switch (type) {
				case 'string':
					return { value: { t: 'string', v: checkString(text, 'Value') } };
				case 'integer':
					return { value: { t: 'integer', v: checkInteger(text.trim(), 'Value') } };
				case 'real': {
					const number = parseReal(text.trim());
					if (number === undefined || !Number.isFinite(number)) return { error: `"${text}" is not a number` };
					return { value: { t: 'real', v: number } };
				}
				case 'bool': {
					const word = text.trim().toLowerCase();
					if (['true', 'yes', '1'].includes(word)) return { value: { t: 'bool', v: true } };
					if (['false', 'no', '0'].includes(word)) return { value: { t: 'bool', v: false } };
					return { error: 'A Boolean is true or false' };
				}
				case 'date': {
					const date = parseDate(text);
					return date ? { value: { t: 'date', v: date } } : { error: 'A date is ISO 8601, such as 2026-01-31T12:00:00Z' };
				}
				case 'data': {
					const hex = text.replace(/\s+/g, '').replace(/^0x/i, '');
					if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) return { error: 'Data is hexadecimal bytes, such as deadbeef' };
					return { value: { t: 'data', v: base64OfHex(hex) } };
				}
			}
		} catch (error) {
			return { error: error.message.replace(/^Value: /, '') };
		}
		return { error: `${type} is not a scalar type` };
	}

	/** The text a value shows in the editor: what `parseScalar` (a scalar) or `parseEditText` reads back to it. */
	function editText(value) {
		if (!SCALARS.has(value.t)) return JSON.stringify(toEditJson(value), null, 2);
		if (value.t === 'data') return hexOf(value.v);
		if (value.t === 'bool') return value.v ? 'true' : 'false';
		return String(value.v);
	}

	/** Checks a value from the page before the host writes it: the shape and every check of `fromEditJson`. */
	function checkValue(value, depth = 0) {
		if (depth > 64) throw new Error('The value nests too deeply');
		if (!value || typeof value !== 'object' || !TYPES.includes(value.t)) throw new Error('Not a property list value');
		switch (value.t) {
			case 'string':
				if (typeof value.v !== 'string') break;
				return { t: 'string', v: checkString(value.v, 'value') };
			case 'integer':
				if (typeof value.v !== 'string') break;
				return { t: 'integer', v: checkInteger(value.v, 'value') };
			case 'real':
				if (typeof value.v !== 'number') break;
				return { t: 'real', v: value.v };
			case 'bool':
				if (typeof value.v !== 'boolean') break;
				return { t: 'bool', v: value.v };
			case 'date': {
				const date = typeof value.v === 'string' ? parseDate(value.v) : undefined;
				if (!date) break;
				return { t: 'date', v: date };
			}
			case 'data':
				if (typeof value.v !== 'string' || !BASE64.test(value.v)) break;
				return { t: 'data', v: value.v };
			case 'array':
				if (!Array.isArray(value.v)) break;
				return { t: 'array', v: value.v.map(item => checkValue(item, depth + 1)) };
			case 'dict':
				if (!Array.isArray(value.v) || !value.v.every(pair => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string')) break;
				return { t: 'dict', v: value.v.map(([key, item]) => [checkString(key, 'key'), checkValue(item, depth + 1)]) };
		}
		throw new Error(`Not a valid ${LABELS[value.t]}`);
	}

	const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

	// The page's helpers.

	const pathId = path => JSON.stringify(path);

	/** Lower-cased text a row's search matches: the key, the preview and, for a container, its JSON (at most 64 KB). */
	function searchText(key, value) {
		let text = `${key}\n${preview(value)}`;
		if (!SCALARS.has(value.t)) {
			try {
				text += '\n' + JSON.stringify(toPlain(value)).slice(0, 65536);
			} catch {}
		} else if (value.t === 'string') {
			text += '\n' + value.v.slice(0, 65536);
		}
		return text.toLowerCase();
	}

	const COMPARE = {
		key: (a, b) => a.key.localeCompare(b.key, undefined, { numeric: true, sensitivity: 'base' }) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
		type: (a, b) => LABELS[a.value.t].localeCompare(LABELS[b.value.t]),
		value: (a, b) => preview(a.value).localeCompare(preview(b.value), undefined, { numeric: true }),
	};

	/**
	 * The rows of the defaults table: the top-level entries that match `query` (every word, case ignored), sorted by
	 * `sort` ('key' | 'type' | 'value') and `direction` (1 | -1), each followed by its children while it is expanded.
	 * `entries` are { key, value, mark?, search? }; a row is { id, depth, key, value, top, expandable, expanded, mark }.
	 */
	function treeRows(entries, { query = '', sort = 'key', direction = 1, expanded = new Set() } = {}) {
		const words = query.toLowerCase().split(/\s+/).filter(Boolean);
		const compare = COMPARE[sort] ?? COMPARE.key;
		const matched = entries.filter(entry => {
			if (!words.length) return true;
			entry.search ??= searchText(entry.key, entry.value);
			return words.every(word => entry.search.includes(word));
		});
		matched.sort((a, b) => (compare(a, b) || COMPARE.key(a, b)) * direction);
		const rows = [];
		const walk = (key, value, path, depth, mark) => {
			const id = pathId(path);
			const expandable = (value.t === 'array' || value.t === 'dict') && value.v.length > 0;
			const open = expandable && expanded.has(id);
			rows.push({ id, path, depth, key, value, top: depth === 0, expandable, expanded: open, mark });
			if (!open) return;
			if (value.t === 'array') value.v.forEach((item, index) => walk(`[${index}]`, item, [...path, index], depth + 1));
			else for (const [name, item] of value.v) walk(name, item, [...path, name], depth + 1);
		};
		for (const entry of matched) walk(entry.key, entry.value, [entry.key], 0, entry.mark);
		return rows;
	}

	/** Sorts plain table rows (objects) by one column; numbers compare as numbers, missing values last. */
	function sortTable(rows, column, direction = 1) {
		return [...rows].sort((a, b) => {
			const x = a[column];
			const y = b[column];
			if (x === y) return 0;
			if (x === undefined || x === null || x === '') return 1;
			if (y === undefined || y === null || y === '') return -1;
			const result = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' });
			return result * direction;
		});
	}

	/** Rows whose listed columns contain every word of `query`, case ignored. */
	function filterTable(rows, columns, query) {
		const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
		if (!words.length) return rows;
		return rows.filter(row => {
			const text = columns.map(column => (row[column] === undefined || row[column] === null ? '' : String(row[column]))).join('\n').toLowerCase();
			return words.every(word => text.includes(word));
		});
	}

	/** The rows a viewport of `height` scrolled to `scrollTop` draws, with `overscan` more on each side. */
	function visibleRange(scrollTop, height, rowHeight, count, overscan = 8) {
		const first = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
		const last = Math.min(count, Math.ceil((scrollTop + height) / rowHeight) + overscan);
		return { start: first, end: Math.max(first, last) };
	}

	/** The file tree's rows: each root, then the children of every expanded folder, in name order, folders first. */
	function fileRows(roots, children, expanded) {
		const rows = [];
		const walk = (node, depth) => {
			const open = node.kind === 'dir' && expanded.has(node.path);
			rows.push({ ...node, depth, expanded: open });
			if (!open) return;
			const list = children[node.path];
			if (!list) {
				rows.push({ kind: 'loading', path: node.path + '\u0000loading', name: 'Loading\u2026', depth: depth + 1 });
				return;
			}
			for (const child of list.entries) walk(child, depth + 1);
			if (list.truncated) rows.push({ kind: 'more', path: node.path + '\u0000more', name: `${list.truncated} more not shown`, depth: depth + 1 });
		};
		for (const root of roots) walk(root, 0);
		return rows;
	}

	function formatBytes(bytes) {
		if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '';
		if (bytes < 1024) return `${bytes} B`;
		const units = ['KB', 'MB', 'GB', 'TB'];
		let value = bytes / 1024;
		let unit = 0;
		while (value >= 1024 && unit < units.length - 1) {
			value /= 1024;
			unit++;
		}
		return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
	}

	/** A time as local "YYYY-MM-DD HH:MM:SS". */
	function formatTime(ms) {
		if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
		const date = new Date(ms);
		const pad = number => String(number).padStart(2, '0');
		return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
	}

	return {
		TYPES, LABELS, SCALARS, preview, toPlain, toEditJson, fromEditJson, parseEditText, parseScalar, parseDate, editText, checkValue, same, byteCount,
		pathId, searchText, treeRows, sortTable, filterTable, visibleRange, fileRows, formatBytes, formatTime,
	};
});
