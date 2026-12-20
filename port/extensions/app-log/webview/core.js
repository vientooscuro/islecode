'use strict';
// The App Log model both sides run: the extension host (require) and the page (a nonce script that sets AppLogCore).
// Pure and synchronous; nothing here touches the DOM, the vscode API or a file.
(function (root, factory) {
	if (typeof module === 'object' && module.exports) module.exports = factory();
	else root.AppLogCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
	/** The key of the plain lines in the hidden set and the counts: no event name is empty. */
	const OTHER = '';
	/** Patterns see at most this much of a line, so a long line cannot make a pattern slow. */
	const MATCH_LIMIT = 4096;

	/** A group's continuation lines keep at most this much text. */
	const MAX_BODY = 64 * 1024;

	/** A fixed-size queue: `push` returns the item it evicts, `at(0)` is the oldest item kept. */
	class RingBuffer {
		constructor(capacity) {
			this.capacity = Math.max(1, Math.floor(capacity));
			this.items = new Array(this.capacity);
			this.start = 0;
			this.size = 0;
		}

		push(item) {
			if (this.size < this.capacity) {
				this.items[(this.start + this.size++) % this.capacity] = item;
				return undefined;
			}
			const evicted = this.items[this.start];
			this.items[this.start] = item;
			this.start = (this.start + 1) % this.capacity;
			return evicted;
		}

		at(index) {
			return index >= 0 && index < this.size ? this.items[(this.start + index) % this.capacity] : undefined;
		}

		clear() {
			this.items = new Array(this.capacity);
			this.start = this.size = 0;
		}

		toArray() {
			const items = new Array(this.size);
			for (let index = 0; index < this.size; index++) items[index] = this.items[(this.start + index) % this.capacity];
			return items;
		}

		/** Keeps the newest items that fit. */
		resize(capacity) {
			const items = this.toArray();
			this.capacity = Math.max(1, Math.floor(capacity));
			this.clear();
			for (const item of items.slice(-this.capacity)) this.push(item);
		}
	}

	/**
	 * `rscode.appLog.eventPatterns` compiled once: each entry needs a `pattern` with a named group `event`, and may have
	 * a `continuation` for the lines that follow its event line. Returns the patterns that compile and one message per
	 * entry that does not.
	 */
	function compilePatterns(entries) {
		const patterns = [];
		const errors = [];
		(Array.isArray(entries) ? entries : []).forEach((entry, index) => {
			const name = entry && typeof entry.label === 'string' && entry.label ? entry.label : `Pattern ${index + 1}`;
			if (!entry || typeof entry.pattern !== 'string' || !entry.pattern) {
				errors.push(`${name}: "pattern" must be a non-empty string.`);
				return;
			}
			const flags = typeof entry.flags === 'string' ? entry.flags.replace(/[gy]/g, '') : '';
			let regex;
			try {
				regex = new RegExp(entry.pattern, flags);
			} catch (error) {
				errors.push(`${name}: ${error.message}`);
				return;
			}
			if (!/\(\?<event>/.test(entry.pattern)) {
				errors.push(`${name}: the pattern needs a named group "event", as in (?<event>\\w+).`);
				return;
			}
			let continuation;
			if (entry.continuation !== undefined) {
				if (typeof entry.continuation !== 'string' || !entry.continuation) {
					errors.push(`${name}: "continuation" must be a non-empty string.`);
					return;
				}
				try {
					continuation = new RegExp(entry.continuation, flags);
				} catch (error) {
					errors.push(`${name}: continuation: ${error.message}`);
					return;
				}
			}
			patterns.push(continuation ? { regex, label: name, continuation } : { regex, label: name });
		});
		return { patterns, errors };
	}

	const subject = text => (text.length > MATCH_LIMIT ? text.slice(0, MATCH_LIMIT) : text);

	/**
	 * The first pattern that matches names the event: { event, params?, continuation? }, or null for a plain line.
	 * `continuation` is the matching pattern's expression for the lines that follow.
	 */
	function classify(text, patterns) {
		const line = subject(text);
		for (const { regex, continuation } of patterns) {
			const groups = regex.exec(line)?.groups;
			const event = groups?.event?.trim();
			if (!event) continue;
			const found = groups.params ? { event, params: groups.params } : { event };
			if (continuation) found.continuation = continuation;
			return found;
		}
		return null;
	}

	/**
	 * Classifies records in arrival order. After an event line whose pattern has a `continuation`, the lines of the same
	 * source and stream that match it join that event: each gets `joined` (the event's record) and adds its text to the
	 * event's `body`, so the event, its count and its filters cover them as one entry. The first line that does not
	 * match ends the group. Returns the record itself, or the event record it joined.
	 */
	class Classifier {
		constructor(patterns) {
			this.patterns = patterns;
			this.open = new Map();
		}

		classify(record) {
			if (record.event !== undefined) return record.joined ?? record;
			const key = `${record.source}\n${record.stream}`;
			const open = this.open.get(key);
			if (open) {
				if (open.continuation.test(subject(record.text))) {
					const parent = open.parent;
					record.event = parent.event;
					record.joined = parent;
					const body = parent.body === undefined ? record.text : `${parent.body}\n${record.text}`;
					parent.body = body.length > MAX_BODY ? body.slice(0, MAX_BODY) : body;
					return parent;
				}
				this.open.delete(key);
			}
			const found = classify(record.text, this.patterns);
			record.event = found ? found.event : null;
			if (found && found.params) record.params = found.params;
			if (found && found.continuation) this.open.set(key, { parent: record, continuation: found.continuation });
			return record;
		}
	}

	/** Sets `event` (null for a plain line) and `params` on a record once; later calls cost one property read. */
	function classifyRecord(record, patterns) {
		if (record.event === undefined) {
			const found = classify(record.text, patterns);
			record.event = found ? found.event : null;
			if (found && found.params) record.params = found.params;
		}
		return record;
	}

	const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

	/** The Output view's filter text (output/filter.rs `set_text`): comma separated, `!` excludes, quotes keep commas. */
	function parseFilter(text) {
		const include = [];
		const exclude = [];
		let current = '';
		let quoted = false;
		const add = () => {
			const pattern = current.trim();
			current = '';
			if (pattern.startsWith('!')) {
				const negative = pattern.slice(1).trim();
				if (negative) exclude.push(new RegExp(escape(negative), 'i'));
			} else if (pattern) {
				include.push(new RegExp(escape(pattern), 'i'));
			}
		};
		for (const char of String(text ?? '')) {
			if (char === '"') quoted = !quoted;
			if (char === ',' && !quoted) add();
			else current += char;
		}
		add();
		return { include, exclude };
	}

	/**
	 * Which event names show. An event is hidden when its box is cleared, or when `hideNew` is set (by Only This or
	 * Hide All) and its box was never checked, so an event that first appears later stays hidden too. The Other Lines
	 * row (OTHER) only follows its own box.
	 */
	class Visibility {
		constructor({ hidden = [], shown = [], hideNew = false } = {}) {
			this.hidden = new Set(hidden);
			this.shown = new Set(shown);
			this.hideNew = hideNew === true;
		}

		isHidden(key) {
			if (key === OTHER) return this.hidden.has(OTHER);
			return this.hidden.has(key) || (this.hideNew && !this.shown.has(key));
		}

		set(key, visible) {
			if (visible) {
				this.hidden.delete(key);
				if (key !== OTHER) this.shown.add(key);
			} else {
				this.shown.delete(key);
				this.hidden.add(key);
			}
		}

		toggle(key) {
			this.set(key, this.isHidden(key));
		}

		showAll() {
			this.hidden.clear();
			this.shown.clear();
			this.hideNew = false;
		}

		/** Every event, also the ones to come; Other Lines keeps its box. */
		hideAll() {
			const other = this.hidden.has(OTHER);
			this.showAll();
			this.hideNew = true;
			if (other) this.hidden.add(OTHER);
		}

		/** Only this event, or only the Other Lines for OTHER. */
		only(key) {
			this.showAll();
			this.hideNew = true;
			if (key !== OTHER) {
				this.shown.add(key);
				this.hidden.add(OTHER);
			}
		}

		toJSON() {
			return { hidden: [...this.hidden], shown: [...this.shown], hideNew: this.hideNew };
		}
	}

	/**
	 * Whether a classified record shows: { mode: 'all'|'events', visibility, include, exclude }. A text pattern matches
	 * the line, its continuation lines (`body`) or its event name.
	 */
	function shown(record, filter) {
		const event = record.event;
		if (event == null && filter.mode === 'events') return false;
		if (filter.visibility.isHidden(event == null ? OTHER : event)) return false;
		const test = pattern => pattern.test(record.text) || (record.body !== undefined && pattern.test(record.body)) || (event != null && pattern.test(event));
		if (filter.exclude.length && filter.exclude.some(test)) return false;
		return !filter.include.length || filter.include.some(test);
	}

	/** The event list: the count and the time last seen per event, over the lines kept. */
	class EventStats {
		constructor() {
			this.events = new Map();
		}

		add(record) {
			const key = record.event == null ? OTHER : record.event;
			const entry = this.events.get(key);
			if (entry) {
				entry.count++;
				if (record.time > entry.last) entry.last = record.time;
			} else {
				this.events.set(key, { count: 1, last: record.time });
			}
		}

		remove(record) {
			const key = record.event == null ? OTHER : record.event;
			const entry = this.events.get(key);
			if (entry && --entry.count <= 0 && key !== OTHER) this.events.delete(key);
		}

		clear() {
			this.events.clear();
		}

		count(key) {
			return this.events.get(key)?.count ?? 0;
		}

		/**
		 * The event rows, without OTHER: every event with lines kept, and every event whose box was cleared, so that it
		 * can be checked again. order: 'name' ascending, 'count' or 'last' descending; ties by name.
		 */
		sorted(order, visibility) {
			const rows = [];
			for (const [name, entry] of this.events) {
				if (name !== OTHER) rows.push({ name, count: entry.count, last: entry.last });
			}
			for (const name of visibility ? visibility.hidden : []) {
				if (name !== OTHER && !this.events.has(name)) rows.push({ name, count: 0, last: 0 });
			}
			const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
			const compare = order === 'count' ? (a, b) => b.count - a.count || byName(a, b)
				: order === 'last' ? (a, b) => b.last - a.last || byName(a, b)
				: byName;
			return rows.sort(compare);
		}
	}

	return { OTHER, MATCH_LIMIT, MAX_BODY, RingBuffer, compilePatterns, classify, classifyRecord, Classifier, parseFilter, Visibility, shown, EventStats };
});
