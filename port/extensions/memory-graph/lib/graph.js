'use strict';
// Keep the snapshot and its indexes off the extension host's event loop. The
// page only needs a window of the outline and the selected object's neighbors.
const nonOwning = e => e.strength === 'weak' || e.strength === 'unowned' || e.strength === 'shortcut';
const possibleCycle = e => !nonOwning(e) && e.strength !== 'conservative';
const priority = e => nonOwning(e) ? 2 : e.strength === 'conservative' || !e.label || e.label === 'internal' || e.label === 'hidden' ? 1 : 0;

// Compact forward and reverse lists, with named fields before incidental pointers.
function adjacency(count, edges, key) {
	const offsets = new Uint32Array(count + 1), order = new Uint32Array(edges.length);
	for (const edge of edges) offsets[edge[key] + 1]++;
	for (let i = 1; i <= count; i++) offsets[i] += offsets[i - 1];
	const cursor = offsets.slice();
	for (let part = 0; part < 3; part++) {
		for (let i = 0; i < edges.length; i++) {
			const edge = edges[i];
			if (priority(edge) === part) order[cursor[edge[key]]++] = i;
		}
	}
	return { offsets, order };
}

function paths(nodes, edges, { offsets, order }) {
	const parent = new Int32Array(nodes.length).fill(-1), queue = new Uint32Array(nodes.length);
	let end = 0;
	for (let i = 0; i < nodes.length; i++) if (nodes[i].root) queue[end++] = i;
	for (let i = 0; i < end; i++) {
		const id = queue[i];
		for (let j = offsets[id]; j < offsets[id + 1]; j++) {
			const edge = edges[order[j]];
			if (nodes[edge.to].root || parent[edge.to] !== -1 || nonOwning(edge)) continue;
			parent[edge.to] = order[j];
			queue[end++] = edge.to;
		}
	}
	return parent;
}

// Iterative Kosaraju. An adapter graph or a heap can have chains much deeper
// than the JS call stack. A reference cycle alone is not a leak diagnosis.
function cycles(n, edges, out, into) {
	const stack = new Uint32Array(n), finish = new Uint32Array(n), visited = new Uint8Array(n);
	const cursor = out.offsets.slice();
	let length = 0;
	for (let root = 0; root < n; root++) {
		if (visited[root]) continue;
		let top = 0;
		stack[top] = root;
		visited[root] = 1;
		while (top >= 0) {
			const id = stack[top];
			if (cursor[id] === out.offsets[id + 1]) {
				finish[length++] = id;
				top--;
				continue;
			}
			const edge = edges[out.order[cursor[id]++]];
			if (!visited[edge.to] && possibleCycle(edge)) {
				visited[edge.to] = 1;
				stack[++top] = edge.to;
			}
		}
	}
	const component = new Uint32Array(n);
	while (length) {
		const root = finish[--length];
		if (!visited[root]) continue;
		let size = 1, self = false;
		stack[0] = root;
		visited[root] = 0;
		for (let j = 0; j < size; j++) {
			const id = stack[j];
			for (let k = into.offsets[id]; k < into.offsets[id + 1]; k++) {
				const edge = edges[into.order[k]], from = edge.from;
				if (!possibleCycle(edge)) continue;
				if (from === id) self = true;
				if (visited[from]) {
					visited[from] = 0;
					stack[size++] = from;
				}
			}
		}
		if (size > 1 || self) for (let j = 0; j < size; j++) component[stack[j]] = root + 1;
	}
	return component;
}

const PAGE = 32;
const BRANCHES = 5;
class Graph {
	constructor(model) {
		const { nodes, edges, source, partial } = model;
		this.nodes = nodes;
		this.edges = edges;
		this.out = adjacency(nodes.length, edges, 'from');
		this.into = adjacency(nodes.length, edges, 'to');
		this.parent = paths(nodes, edges, this.out);
		this.component = cycles(nodes.length, edges, this.out, this.into);
		let best = -1, selected = 0, cycleCount = 0;
		for (let id = 0; id < nodes.length; id++) {
			if (this.component[id]) cycleCount++;
			const node = nodes[id];
			if (node.kind !== 'object' && node.kind !== 'array' && node.kind !== 'closure') continue;
			const incoming = this.into.offsets[id + 1] - this.into.offsets[id];
			const outgoing = this.out.offsets[id + 1] - this.out.offsets[id];
			const score = (node.kind === 'object' ? 3 : 0) + (incoming && outgoing ? 2 : 0)
				+ (this.component[id] ? 2 : 0) + (this.parent[id] >= 0 ? 1 : 0)
				+ (source === 'apple' && edges[this.out.order[this.out.offsets[id]]]?.strength === 'strong' && outgoing ? 6 : 0);
			if (score > best) { best = score; selected = id; }
		}
		this.initial = model.selected ?? selected;
		this.summary = { source, partial, count: nodes.length, links: edges.length, cycleCount };
	}

	node(id) {
		const { type, kind, address, size, root } = this.nodes[id];
		return { id, type, kind, address, size, root, cycle: !!this.component[id] };
	}

	reference(edge, incoming) {
		const peer = incoming ? edge.from : edge.to;
		return { ...this.node(peer), label: edge.label, strength: edge.strength,
			inCycle: possibleCycle(edge) && !!this.component[peer] && this.component[peer] === this.component[incoming ? edge.to : edge.from] };
	}

	references(id, side, start) {
		const incoming = side === 'incoming';
		const { offsets, order } = incoming ? this.into : this.out;
		const total = offsets[id + 1] - offsets[id];
		start = Math.min(start, Math.floor(Math.max(0, total - 1) / PAGE) * PAGE);
		const rows = [];
		for (let i = start; i < Math.min(total, start + PAGE); i++) rows.push(this.reference(this.edges[order[offsets[id] + i]], incoming));
		return { id, side, total, start, limit: PAGE, rows };
	}

	// Find a shortest loop through this object only when the inspector asks.
	// Distinct loops can share a component, so its members alone are not a path.
	loop(id) {
		if (!this.component[id]) return [];
		const parent = new Int32Array(this.nodes.length).fill(-1), queue = new Uint32Array(this.nodes.length);
		queue[0] = id;
		let end = 1;
		for (let i = 0; i < end; i++) {
			const node = queue[i];
			for (let j = this.out.offsets[node]; j < this.out.offsets[node + 1]; j++) {
				const index = this.out.order[j], edge = this.edges[index], next = edge.to;
				if (this.component[next] !== this.component[id] || !possibleCycle(edge) || parent[next] !== -1) continue;
				if (next === id) {
					const trace = [index];
					for (let p = node; p !== id; p = this.edges[parent[p]].from) trace.push(parent[p]);
					return trace.reverse();
				}
				parent[next] = index;
				queue[end++] = next;
			}
		}
		return [];
	}

	trace(id, side, start) {
		if (this.last?.id !== id || this.last.side !== side) {
			const path = [];
			if (side === 'path') {
				for (let p = id; this.parent[p] !== -1; p = this.edges[this.parent[p]].from) path.push(this.parent[p]);
				path.reverse();
			}
			this.last = { id, side, path: side === 'loop' ? this.loop(id) : path };
		}
		const { path } = this.last;
		const total = path.length + 1;
		const rows = [];
		start = Math.min(start, Math.floor((total - 1) / PAGE) * PAGE);
		if (start === 0) rows.push(this.node(path.length ? this.edges[path[0]].from : id));
		for (let i = Math.max(1, start); i < Math.min(total, start + PAGE); i++) rows.push(this.reference(this.edges[path[i - 1]], false));
		return { id, side, total, start, limit: PAGE, rows };
	}

	scene(id, showWeak) {
		const seen = new Map([[id, { ...this.node(id), column: 0 }]]);
		const links = new Map();
		const visit = (index, peer, column, position) => {
			if (!seen.has(peer)) seen.set(peer, { ...this.node(peer), column });
			const { from, to, label, strength } = this.edges[index];
			const key = from + ':' + to + ':' + (strength ?? '');
			let link = links.get(key);
			if (!link) {
				link = { from, to, label, strength, position, count: 0 };
				links.set(key, link);
			}
			link.count++;
		};
		const primary = this.parent[id] >= 0 ? this.edges[this.parent[id]].from : undefined;
		const direct = (list, key, column) => {
			let hidden = 0, branches = 0;
			if (column < 0 && primary !== undefined) {
				seen.set(primary, { ...this.node(primary), column });
				branches++;
			}
			const end = list.offsets[id + 1];
			for (let i = list.offsets[id]; i < end; i++) {
				const index = list.order[i], edge = this.edges[index], peer = edge[key];
				if (column > 0 && peer === id) continue;
				if (!showWeak && nonOwning(edge)) continue;
				if (!seen.has(peer) && ++branches > BRANCHES) { hidden++; continue; }
				visit(index, peer, column, i - list.offsets[id]);
			}
			return hidden;
		};
		const moreIn = direct(this.into, 'from', -1);
		const moreOut = direct(this.out, 'to', 1);
		// Balance bidirectional neighbors without moving the primary root path.
		const peers = [...seen.values()].filter(item => item.column === -1);
		const outgoing = new Set();
		for (const edge of links.values()) if (edge.from === id) outgoing.add(edge.to);
		let imbalance = peers.length - (seen.size - 1 - peers.length);
		for (const item of peers.reverse()) {
			if (imbalance < 2) break;
			if (outgoing.has(item.id) && item.id !== primary) {
				item.column = 1;
				imbalance -= 2;
			}
		}
		let cropped = false;
		const routed = new Set();
		// Keep one shortest path per incoming branch. Stop paths that re-enter
		// the focus, merge at shared ancestors, and leave deeper chains navigable.
		for (const item of [...seen.values()].filter(node => node.column === -1)) {
			let target = item.id;
			for (let col = -2; this.parent[target] >= 0; col--) {
				const index = this.parent[target], from = this.edges[index].from;
				if (from === id || routed.has(target)) break;
				if (col < -5) { cropped = true; break; }
				routed.add(target);
				// An outgoing peer can be an ancestor in a cycle. Route it on
				// the incoming side so its own path continues back to the root.
				const ancestor = seen.get(from);
				if (ancestor?.column > 0) ancestor.column = col;
				visit(index, from, col);
				target = from;
			}
		}
		return {
			id, nodes: [...seen.values()], edges: [...links.values()], moreIn, moreOut, cropped,
			hasPath: this.parent[id] >= 0,
			incoming: this.references(id, 'incoming', 0), outgoing: this.references(id, 'outgoing', 0),
		};
	}
}

module.exports = { Graph };
