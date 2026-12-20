// The pure part of the String Catalog page: the state of a key, progress per language and filters (test/model.test.ts).
// Loaded as a script by the page and as a module by the tests.
(function (root) {
	function unitsOf(row, lang) {
		return row.l[lang]?.u ?? [];
	}

	/** One state for the whole key: stale, not translatable, else the worst state of any language. */
	function rowState(row, languages, source) {
		if (row.x === 'stale') {
			return 'stale';
		}
		if (row.nt) {
			return 'dont_translate';
		}
		let state = 'translated';
		for (const lang of languages) {
			const units = unitsOf(row, lang);
			if (!units.length) {
				if (lang !== source) {
					return 'new';
				}
				continue;
			}
			for (const unit of units) {
				if (unit.s === 'new') {
					return 'new';
				}
				if (unit.s === 'needs_review') {
					state = 'needs_review';
				}
			}
		}
		return state;
	}

	function progressOf(rows, lang, source) {
		let done = 0;
		let total = 0;
		for (const row of rows) {
			if (row.nt || row.x === 'stale') {
				continue;
			}
			total++;
			const units = unitsOf(row, lang);
			if (units.length ? units.every(unit => unit.s === 'translated') : lang === source) {
				done++;
			}
		}
		return { done, total };
	}

	function matches(row, text) {
		if (!text) {
			return true;
		}
		if (row.h === undefined) {
			const parts = [row.k, row.c ?? ''];
			for (const cell of Object.values(row.l)) {
				for (const unit of cell.u) {
					parts.push(unit.v);
				}
			}
			Object.defineProperty(row, 'h', { value: parts.join('\n').toLowerCase(), enumerable: false, writable: true });
		}
		return row.h.includes(text.toLowerCase());
	}

	function filterRows(rows, filter, languages, source) {
		const all = filter.state === 'all';
		return rows.filter(row => matches(row, filter.text) && (all || rowState(row, languages, source) === filter.state));
	}

	const api = { rowState, progressOf, matches, filterRows };
	if (typeof module !== 'undefined') {
		module.exports = api;
	} else {
		root.XcModel = api;
	}
})(typeof window !== 'undefined' ? window : globalThis);
