'use strict';
// The last responses of each request, in memory only, within a budget of body bytes over all of them.

class History {
	constructor({ perRequest = 20, maxBytes = 64 * 1024 * 1024 } = {}) {
		this.perRequest = perRequest;
		this.maxBytes = maxBytes;
		this.entries = [];
		this.sequence = 0;
	}

	add(key, exchange) {
		const entry = { id: ++this.sequence, key, exchange };
		this.entries.push(entry);
		const same = this.entries.filter(item => item.key === key);
		if (same.length > this.perRequest) {
			this.entries.splice(this.entries.indexOf(same[0]), 1);
		}
		let bytes = this.entries.reduce((sum, item) => sum + (item.exchange.body?.length ?? 0), 0);
		while (bytes > this.maxBytes && this.entries.length > 1) {
			bytes -= this.entries.shift().exchange.body?.length ?? 0;
		}
		return entry;
	}

	of(key) {
		return this.entries.filter(item => item.key === key);
	}

	get(id) {
		return this.entries.find(item => item.id === id);
	}
}

module.exports = { History };
