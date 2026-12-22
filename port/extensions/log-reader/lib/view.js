'use strict';
// One readable log: its sources, filter and window, and the document made of them.

const path = require('path');
const { openFile, openText, isStrict, lineOf } = require('./reader');
const { loadWindow, extendWindow, LIMITS } = require('./window');
const { render } = require('./render');
const { groupMessages } = require('./group');
const { fileInside } = require('./links');

const FOLLOW_LIMITS = { events: 10_000, lines: 40_000, chars: 4 * 1024 * 1024 };

const count = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const bytes = n => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

/** A file of the workspace must not lead out of it through a link. */
async function openSpec(spec, roots) {
	if (spec.text !== undefined) {
		return openText(spec.text);
	}
	const lexical = roots.some(root => path.resolve(spec.path).startsWith(root + path.sep));
	if (lexical && !(await fileInside(spec.path, roots))) {
		throw new Error(`${path.basename(spec.path)} is not a file inside the workspace.`);
	}
	return openFile(spec.path);
}

class LogView {
	/** `specs` are `{ name, path }` or `{ name, text }`; `roots` the workspace folders. */
	constructor({ specs, name, filter = '', relative = false, follow = false, roots = [] }) {
		Object.assign(this, { specs, name, filter, relative, follow, roots });
		this.window = undefined;
		this.lines = [];
		this.text = '';
	}

	get limits() {
		return this.follow ? FOLLOW_LIMITS : LIMITS;
	}

	/** Runs `work(sources)` with the sources open and closes them after. */
	async withSources(work) {
		const sources = [];
		try {
			for (const spec of this.specs) {
				const source = await openSpec(spec, this.roots);
				sources.push({ source, strict: spec.strict });
			}
			for (const [index, item] of sources.entries()) {
				this.specs[index].strict = item.strict ??= await isStrict(item.source);
			}
			return await work(sources);
		} finally {
			await Promise.all(sources.map(item => item.source.close()));
		}
	}

	/** One load at a time: a follow tick and a reload must not interleave. */
	queue(work) {
		return (this.busy = (this.busy ?? Promise.resolve()).then(work, work));
	}

	load(options = {}) {
		return this.queue(() =>
			this.withSources(async sources => {
				this.window = await loadWindow(sources, this.filter, { limits: this.limits, follow: this.follow, ...options });
				this.sizes = sources.map(item => item.source.size);
				this.draw();
			}),
		);
	}

	/** Reads what followed files grew by; true when the document changed. */
	extend() {
		return this.queue(async () => {
			const changed = await this.withSources(async sources => {
				const result = await extendWindow(this.window, sources, this.filter, this.limits);
				this.sizes = sources.map(item => item.source.size);
				if (result.reload) {
					this.window = await loadWindow(sources, this.filter, { limits: this.limits, follow: true });
					this.note = 'A file was truncated or replaced and was read again.';
					return true;
				}
				return result.added > 0 || this.grew();
			});
			if (changed) {
				this.draw();
			}
			return changed;
		});
	}

	/** A stack trace appended to the last event changes its lines without adding one. */
	grew() {
		return this.window.events.reduce((sum, event) => sum + event.lines.length, 0) !== this.drawnLines;
	}

	header() {
		const { events, truncated, cancelled, reached } = this.window;
		const total = this.sizes.reduce((sum, size) => sum + size, 0);
		const first = [this.name, `${count(events.length)} ${this.filter ? 'matching ' : ''}event${events.length === 1 ? '' : 's'}`, this.relative ? 'time from the first line' : 'local time'];
		if (this.follow) {
			first.push('following');
		}
		const header = this.filter ? [`Filter: ${this.filter}`, first.join(' · ')] : [first.join(' · ')];
		if (truncated || cancelled) {
			const read = total - reached.reduce((sum, item) => sum + item.reached, 0);
			header.push(`${cancelled ? 'Reading was stopped' : `Only the last ${count(events.length)} are shown`}: the newest ${bytes(read)} of ${bytes(total)}. Filter to reach older events.`);
		}
		if (this.note) {
			header.push(this.note);
		}
		if (!events.length) {
			header.push(this.filter ? 'No event matches the filter.' : 'No events.');
		}
		return header;
	}

	draw() {
		const { text, lines } = render(this.window.events, { relative: this.relative, header: this.header(), files: this.specs.map(spec => spec.name) });
		this.text = text;
		this.lines = lines;
		this.drawnLines = this.window.events.reduce((sum, event) => sum + event.lines.length, 0);
	}

	eventAt(line) {
		return this.window?.events[this.lines[line]];
	}

	/** `{ path, line }` of an event in its file, or undefined for pasted text. */
	async originOf(event) {
		const spec = this.specs[event.file ?? 0];
		if (spec.path === undefined) {
			return undefined;
		}
		const source = await openSpec(spec, this.roots);
		try {
			return { path: spec.path, line: await lineOf(source, event.offset) };
		} finally {
			await source.close();
		}
	}

	group(options) {
		return this.withSources(sources => groupMessages(sources, this.filter, options));
	}

	/** The same sources under another filter. */
	with(filter) {
		return new LogView({ specs: this.specs, name: this.name, relative: this.relative, follow: this.follow, roots: this.roots, filter });
	}

	/** The tab title: the sources, and the filter when there is one. */
	title() {
		const filter = this.filter.length > 40 ? `${this.filter.slice(0, 39)}…` : this.filter;
		// Slashes would make the title only the last part of the path.
		return `${this.name} [${filter || 'Readable'}]`.replace(/[\\/]/g, '∕').replace(/[\x00-\x1f?#]/g, ' ');
	}

	release() {
		this.window = undefined;
		this.lines = [];
		this.text = '';
	}
}

module.exports = { LogView, FOLLOW_LIMITS, count, bytes };
