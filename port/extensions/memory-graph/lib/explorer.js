'use strict';
const { Graph } = require('./graph');
const WINDOW = 160;
const KINDS = ['object', 'array', 'closure', 'scope', 'stack', 'group', 'region', 'allocation'];
const index = n => Number.isSafeInteger(n) && n >= 0;
const address = node => node.address || '#' + (node.id + 1);

class Explorer {
	constructor(model) {
		this.graph = new Graph(model);
		this.groups = [];
		this.byNode = new Uint32Array(model.nodes.length);
		this.expanded = new Set();
		this.selected = this.graph.initial;
		this.history = [this.selected];
		this.position = 0;
		this.query = '';
		this.cycles = false;
		this.showWeak = true;
		const types = new Map();
		for (let id = 0; id < model.nodes.length; id++) {
			const { kind, type } = model.nodes[id];
			const key = kind + '/' + type;
			let group = types.get(key);
			if (!group) {
				group = { kind, type, ids: [], cycle: false };
				types.set(key, group);
				this.groups.push(group);
			}
			group.ids.push(id);
			if (this.graph.component[id]) group.cycle = true;
		}
		const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
		this.groups.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || collator.compare(a.type, b.type));
		this.groups.forEach((item, group) => {
			for (const id of item.ids) this.byNode[id] = group;
		});
		this.expanded.add(this.byNode[this.selected]);
		this.filter();
	}

	filter() {
		const term = this.query.trim().toLowerCase();
		const { nodes, edges, component } = this.graph;
		const fields = new Set();
		if (term) {
			for (const edge of edges) if (edge.label?.toLowerCase().includes(term)) fields.add(edge.to);
		}
		this.matches = 0;
		for (const group of this.groups) {
			const byType = group.type.toLowerCase().includes(term);
			group.shown = byType && !this.cycles ? group.ids : group.ids.filter(id =>
				(!this.cycles || component[id]) && (byType || fields.has(id) || address({ id, address: nodes[id].address }).toLowerCase().includes(term)));
			this.matches += group.shown.length;
		}
		this.flatten();
	}

	flatten() {
		// Negative entries encode type headings. Never send the full outline across the bridge.
		const expanded = this.query || this.cycles ? this.filteredExpanded : this.expanded;
		const flat = this.flat ??= new Int32Array(this.groups.length + this.byNode.length);
		let total = 0;
		for (let i = 0; i < this.groups.length; i++) {
			const group = this.groups[i];
			if (!group.shown.length) continue;
			group.row = total;
			flat[total++] = ~i;
			if (expanded.has(i)) {
				flat.set(group.shown, total);
				total += group.shown.length;
			}
		}
		this.open = expanded;
		this.total = total;
		this.selectedRow = flat.subarray(0, total).indexOf(this.selected);
	}

	outline(start = this.selectedRow - WINDOW / 2, limit = WINDOW) {
		const rows = [];
		start = Math.max(0, Math.min(start, this.total - limit));
		for (let i = start; i < Math.min(this.total, start + limit); i++) {
			const id = this.flat[i];
			if (id >= 0) rows.push({ ...this.graph.node(id), group: this.byNode[id], parentRow: this.groups[this.byNode[id]].row });
			else {
				const { kind, type, shown, cycle } = this.groups[~id];
				rows.push({ group: ~id, kind, type, count: shown.length, open: this.open.has(~id), cycle });
			}
		}
		return { start, total: this.total, selectedRow: this.selectedRow, matches: this.matches, rows };
	}

	view() {
		return { type: 'view', summary: this.graph.summary, outline: this.outline(),
			query: this.query, cycles: this.cycles, showWeak: this.showWeak, back: this.position > 0,
			forward: this.position < this.history.length - 1, scene: this.graph.scene(this.selected, this.showWeak) };
	}

	select(id) {
		this.selected = id;
		const group = this.byNode[id];
		if (!this.groups[group].shown.includes(id)) {
			this.query = '';
			this.cycles = false;
			this.filter();
		}
		if (this.open.has(group)) this.selectedRow = this.flat.subarray(0, this.total).indexOf(id);
		else { this.open.add(group); this.flatten(); }
		return this.view();
	}

	request(message) {
		const { type, id, group, start, side, text, cycles } = message ?? {};
		switch (type) {
			case 'ready': return this.view();
			case 'select':
				if (!index(id) || id >= this.byNode.length) return;
				if (id !== this.selected) {
					this.history.splice(this.position + 1);
					this.history.push(id);
					if (this.history.length > 100) this.history.shift();
					this.position = this.history.length - 1;
				}
				return this.select(id);
			case 'back': if (this.position) return this.select(this.history[--this.position]); break;
			case 'forward': if (this.position + 1 < this.history.length) return this.select(this.history[++this.position]); break;
			case 'weak':
				if (typeof message.show !== 'boolean') return;
				this.showWeak = message.show;
				return this.view();
			case 'rows':
				if (index(start)) {
					const limit = index(message.limit) ? Math.max(WINDOW, Math.min(message.limit, 512)) : WINDOW;
					return { type, outline: this.outline(start, limit) };
				}
				break;
			case 'group':
				if (!index(group) || !this.groups[group]?.shown.length || !index(start)) return;
				if (!this.open.delete(group)) this.open.add(group);
				this.flatten();
				return { type: 'rows', outline: this.outline(start) };
			case 'filter':
				if (typeof text !== 'string' || text.length > 160 || typeof cycles !== 'boolean') return;
				this.query = text;
				this.cycles = cycles;
				this.filteredExpanded = new Set();
				this.filter();
				if (this.matches <= 100) {
					this.groups.forEach((group, i) => { if (group.shown.length) this.filteredExpanded.add(i); });
					this.flatten();
				}
				return { type, outline: this.outline(0), cycles, query: text };
			case 'refs':
				if (!index(start) || id !== this.selected) return;
				if (side === 'incoming' || side === 'outgoing') {
					return { type, page: this.graph.references(id, side, start) };
				}
				if (side === 'path' || side === 'loop') return { type, page: this.graph.trace(id, side, start) };
		}
	}
}

module.exports = { Explorer };
