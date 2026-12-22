'use strict';

// The results grid's logic without the DOM. The page inlines this file; node tests require it.
(function () {
	const numericType = /^(tinyint|smallint|mediumint|int[248]?|integer|bigint|long|serial|decimal|numeric|float[48]?|double|real|money|oid|year)\b(?!\[)/i;
	const numberText = /^-?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
	const integerText = /^-?\d+$/;
	const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

	// A declared type decides. Without one, every value has to look like a number.
	function isNumeric(type, rows, column) {
		if (type) return numericType.test(type);
		let seen = false;
		for (const row of rows) {
			const value = row[column];
			if (value === null || value === '') continue;
			if (!numberText.test(value)) return false;
			seen = true;
		}
		return seen;
	}

	function compareNumbers(a, b) {
		// Doubles lose the last digits of 64-bit keys.
		if (integerText.test(a) && integerText.test(b)) {
			const x = BigInt(a), y = BigInt(b);
			return x < y ? -1 : x > y ? 1 : 0;
		}
		const x = Number(a), y = Number(b);
		return x < y ? -1 : x > y ? 1 : Number.isNaN(x) - Number.isNaN(y);
	}

	// Indices of the rows to show. NULL stays last in both directions.
	function arrange(rows, { filter = '', sort, numeric } = {}) {
		const needle = filter.toLowerCase();
		const order = [];
		for (let i = 0; i < rows.length; i++) {
			if (!needle || rows[i].some(value => (value === null ? 'null' : value.toLowerCase()).includes(needle))) order.push(i);
		}
		if (!sort) return order;
		const { column, direction } = sort;
		const compare = numeric ? compareNumbers : collator.compare;
		return order.sort((i, j) => {
			const a = rows[i][column], b = rows[j][column];
			if (a === null || b === null) return (a === null) - (b === null);
			return compare(a, b) * direction;
		});
	}

	// Three states per column: ascending, descending, unsorted.
	function nextSort(sort, column) {
		if (sort?.column !== column) return { column, direction: 1 };
		return sort.direction === 1 ? { column, direction: -1 } : undefined;
	}

	// An unquoted empty field is NULL, as in PostgreSQL's COPY.
	function toCsv(columns, rows) {
		const field = value => value === null ? '' : value === '' || /[",\r\n]|^\s|\s$/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
		return [columns, ...rows].map(row => row.map(field).join(',')).join('\r\n') + '\r\n';
	}

	function toMarkdown(columns, rows) {
		const cell = value => value === null ? 'NULL' : value.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\r\n|\r|\n/g, '<br>');
		const line = row => '| ' + row.map(cell).join(' | ') + ' |';
		return [line(columns), '|' + columns.map(() => ' --- |').join(''), ...rows.map(line)].join('\n') + '\n';
	}

	// Numbers become JSON numbers only when that keeps every digit.
	function toJson(columns, types, rows) {
		const names = columns.map((name, i) => {
			let unique = name;
			for (let n = 2; columns.indexOf(unique) >= 0 && columns.indexOf(unique) < i; n++) unique = name + '_' + n;
			return unique;
		});
		const numeric = columns.map((_, i) => !!types?.[i] && numericType.test(types[i]));
		const value = (text, i) => numeric[i] && text !== null && String(Number(text)) === text ? Number(text) : text;
		return JSON.stringify(rows.map(row => Object.fromEntries(row.map((text, i) => [names[i], value(text, i)]))), null, 2);
	}

	function pretty(value) {
		if (value === null) return 'NULL';
		if (/^\s*[{[]/.test(value)) {
			try { return JSON.stringify(JSON.parse(value), null, 2); } catch {}
		}
		return value;
	}

	// The grid's font is monospaced, so the longest text gives the width.
	function fitWidth(rows, column, header, type, charWidth, max = 320) {
		let length = 0;
		for (const row of rows) {
			const value = row[column];
			length = Math.max(length, value === null ? 4 : value.length);
			if (length * charWidth >= max) break;
		}
		// The header leaves room for the sort arrow.
		length = Math.max(length, header.length + 2, type?.length ?? 0);
		return Math.min(max, Math.max(64, Math.ceil(length * charWidth) + 20));
	}

	// Column left edges, with the total width last.
	function offsets(widths, start = 0) {
		const edges = [start];
		for (const width of widths) edges.push(edges.at(-1) + width);
		return edges;
	}

	// The columns that intersect a viewport, as [first, end).
	function visibleColumns(edges, scroll, width, over = 1) {
		const count = edges.length - 1;
		let low = 0, high = count;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (edges[middle + 1] <= scroll) low = middle + 1;
			else high = middle;
		}
		let end = low;
		while (end < count && edges[end] < scroll + width) end++;
		return [Math.max(0, low - over), Math.min(count, end + over)];
	}

	function visibleRows(count, height, scroll, viewport, over = 6) {
		return [Math.max(0, Math.floor(scroll / height) - over), Math.min(count, Math.ceil((scroll + viewport) / height) + over)];
	}

	// The catalog object a "schema.table.column" reference points at, or -1.
	function findReference(items, reference) {
		const dot = reference.lastIndexOf('.');
		const target = dot < 0 ? reference : reference.slice(0, dot);
		const queryable = item => ['Table', 'View', 'Entity', 'Collection'].includes(item.kind);
		return items.findIndex(item => queryable(item) && (item.schema ? item.schema + '.' + item.name : item.name) === target);
	}

	// Drivers put row values into their messages: quoted, or as PostgreSQL's (column)=(value). A value
	// can hold quotes and line breaks, so pairs cannot be trusted: everything from the first such mark
	// to the last goes, unless each quote pairs up and repeats what the query itself says.
	function redactError(error, query) {
		// The apostrophe of "Can't" is not a quote. The replacement keeps every position.
		const text = error.replace(/n't\b/g, 'n\u2019t');
		const from = text.search(/["']|=\(|contains \(/);
		if (from < 0) return error;
		const count = mark => text.split(mark).length - 1;
		const single = count('\''), double = count('"');
		const pieces = [...text.matchAll(/(?<![\p{L}\p{N}_])(?:'([^'\n]*)'|"([^"\n]*)")(?![\p{L}\p{N}_])/gu)];
		if (!/=\(|contains \(/.test(text) && pieces.length * 2 === single + double && pieces.every(m => query.includes(m[1] ?? m[2]))) return error;
		const last = Math.max(text.lastIndexOf('\''), text.lastIndexOf('"'), text.lastIndexOf(')'));
		// The value may run past the last mark: a quote without a partner, one inside a word, or a
		// message the worker cut at its length limit.
		const open = single % 2 || double % 2 || last <= from || /^[\p{L}\p{N}_]/u.test(text.slice(last + 1)) || error.length >= 1000;
		const rest = open ? '' : error.slice(last + 1);
		return error.slice(0, from) + '…' + rest;
	}

	// A draft never carries row values.
	function askDraft({ kind, object, query = '', error = '' }) {
		const subject = object ? ' on ' + object : '';
		const code = query ? '\n\n```\n' + (query.length > 4000 ? query.slice(0, 4000) + '\n…' : query) + '\n```' : '';
		if (kind === 'structure') return 'Explain the structure of ' + object + ' and how it relates to other tables.';
		if (kind === 'error') return 'This query' + subject + ' failed:' + code + '\n\nError: ' + redactError(error, query) + '\n\nExplain why and suggest a fix.';
		return 'Help me analyze the results of this query' + subject + ':' + code;
	}

	const api = { isNumeric, arrange, nextSort, toCsv, toMarkdown, toJson, pretty, fitWidth, offsets, visibleColumns, visibleRows, findReference, askDraft };
	if (typeof module !== 'undefined') module.exports = api;
	else globalThis.gridLogic = api;
})();
