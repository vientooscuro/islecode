'use strict';
// The App Log of one window in the extension host: a bounded ring of lines from every source, classified into events
// only when the page needs them, and handed to the page in batches while it shows and runs.
const { RingBuffer, compilePatterns, Classifier } = require('../webview/core');
const { Batcher } = require('./batcher');

const CHUNK = 2000;
const MAX_TEXT = 64 * 1024;

class AppLogModel {
	/**
	 * post(message) reaches the page. `defer` runs the next snapshot chunk; it yields to the host's other work between
	 * chunks, so showing a full log never blocks the extension host for long.
	 */
	constructor({ maxLines = 20000, patterns = [], post, state = () => ({}), now = Date.now, defer = setImmediate, batch } = {}) {
		this.ring = new RingBuffer(maxLines);
		this.post = post;
		this.state = state;
		this.now = now;
		this.defer = defer;
		this.seq = 0;
		this.visible = false;
		this.paused = false;
		this.generation = 0;
		this.page = 0;
		this.errors = [];
		this.setPatterns(patterns, false);
		this.batcher = new Batcher((records, dropped) => this.post({ type: 'append', ...this.serialize(records), dropped }), { ...batch, limit: this.ring.capacity });
	}

	/** One line of app output. While the view is hidden or paused this is all the work there is. */
	ingest(source, stream, text) {
		const record = { seq: ++this.seq, time: this.now(), source, stream, text: text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text, event: undefined };
		this.ring.push(record);
		this.batcher.add(record);
		return record;
	}

	/**
	 * The page's form of records, in arrival order: a continuation line is no row of its own, it extends its event's
	 * `body`. An event the page already has gets its longer body in `bodies`.
	 */
	serialize(records) {
		const out = [];
		const bodies = new Map();
		for (const record of records) {
			const owner = this.classifier.classify(record);
			if (owner !== record) {
				if (owner.page === this.page) bodies.set(owner.seq, owner);
				continue;
			}
			out.push(record);
		}
		const wire = record => {
			const item = { seq: record.seq, time: record.time, source: record.source, stream: record.stream, text: record.text, event: record.event };
			if (record.params !== undefined) item.params = record.params;
			if (record.body !== undefined) item.body = record.body;
			return item;
		};
		for (const record of out) record.page = this.page;
		const message = { records: out.map(wire) };
		if (bodies.size) message.bodies = [...bodies.values()].map(record => ({ seq: record.seq, body: record.body }));
		return message;
	}

	/** Compiles `rscode.appLog.eventPatterns`; a change classifies the kept lines again. Returns the pattern errors. */
	setPatterns(entries, resend = true) {
		const { patterns, errors } = compilePatterns(entries);
		this.patterns = patterns;
		this.errors = errors;
		this.classifier = new Classifier(patterns);
		if (resend) {
			for (const record of this.ring.toArray()) {
				record.event = undefined;
				delete record.params;
				delete record.body;
				delete record.joined;
			}
			this.snapshot();
		}
		return errors;
	}

	setMaxLines(maxLines) {
		if (maxLines === this.ring.capacity) return;
		this.ring.resize(maxLines);
		this.batcher.limit = this.ring.capacity;
		this.snapshot();
	}

	setVisible(visible) {
		this.visible = visible;
		if (visible) this.snapshot();
		else this.stop();
	}

	setPaused(paused) {
		this.paused = paused;
		if (paused) this.stop();
		else this.snapshot();
	}

	clear() {
		this.ring.clear();
		this.stop();
		this.snapshot();
	}

	stop() {
		this.generation++;
		this.batcher.setActive(false);
	}

	/**
	 * Sends the page every kept line: a reset with the first chunk and the page's saved state, the rest in deferred
	 * chunks, then live batches unless paused.
	 */
	snapshot() {
		this.stop();
		if (!this.visible) return;
		const generation = this.generation;
		this.page++;
		// Paused, the page gets the lines up to now; running, it catches up with the lines that arrive meanwhile.
		const frozen = this.paused ? this.seq : Infinity;
		const send = (after, first) => {
			if (generation !== this.generation) return;
			const oldest = this.ring.at(0);
			const from = oldest ? Math.max(0, after + 1 - oldest.seq) : 0;
			const records = [];
			for (let index = from; index < this.ring.size && records.length < CHUNK; index++) {
				const record = this.ring.at(index);
				if (record.seq > frozen) break;
				records.push(record);
			}
			const message = this.serialize(records);
			if (first) {
				this.post({ type: 'reset', ...message, maxLines: this.ring.capacity, paused: this.paused, errors: this.errors, ...this.state() });
			} else if (records.length) {
				this.post({ type: 'append', ...message, dropped: 0 });
			}
			const last = records.length ? records[records.length - 1].seq : after;
			if (last < Math.min(this.seq, frozen) && records.length) {
				this.defer(() => send(last, false));
			} else if (!this.paused) {
				this.batcher.setActive(true);
			}
		};
		send(0, true);
	}

	dispose() {
		this.stop();
		this.ring.clear();
	}
}

module.exports = { AppLogModel, CHUNK };
