'use strict';
// Chrome DevTools HeapSnapshot and WebKit HeapSnapshotBuilder use different
// encodings: V8 targets are offsets in nodes, WebKit targets are identifiers.
const { identifier, MAX_NODES, MAX_EDGES, GraphError } = require('./limits');

function check(ok) {
	if (!ok) throw new GraphError('Unsupported or incomplete JavaScript heap snapshot.');
}

function checkSize(nodes, edges) {
	check(Number.isInteger(nodes) && nodes > 0 && Number.isInteger(edges));
	if (nodes > MAX_NODES || edges > MAX_EDGES) throw new GraphError('This heap snapshot has too many objects or references. Capture a smaller snapshot.');
}

function uint(value) {
	check(Number.isSafeInteger(value) && value >= 0);
	return value;
}

function at(table, index) {
	check(Array.isArray(table) && typeof table[uint(index)] === 'string');
	return table[index];
}

function v8({ snapshot, nodes: raw, edges: links, strings }) {
	const { node_fields: nf, edge_fields: ef, node_types: nt, edge_types: et } = snapshot.meta;
	check(Array.isArray(nf) && Array.isArray(ef) && Array.isArray(nt) && Array.isArray(et));
	const [type, name, id, size, count] = ['type', 'name', 'id', 'self_size', 'edge_count'].map(key => nf.indexOf(key));
	const [kind, key, target] = ['type', 'name_or_index', 'to_node'].map(field => ef.indexOf(field));
	check(Math.min(type, name, id, size, count, kind, key, target) >= 0);
	checkSize(raw.length / nf.length, links.length / ef.length);
	check(snapshot.node_count === raw.length / nf.length && snapshot.edge_count === links.length / ef.length);
	const nodes = [], edges = [];
	let cursor = 0;
	for (let i = 0; i < raw.length; i += nf.length) {
		const tag = at(nt[type], raw[i + type]);
		// String, regexp, script and code names can contain their entire contents.
		const className = ['object', 'closure', 'native'].includes(tag) ? identifier(at(strings, raw[i + name]), tag) : identifier(tag, 'Object');
		const root = i === 0;
		const nodeKind = root || tag === 'synthetic' ? 'group' : tag === 'closure' ? 'closure' :
			tag === 'array' || className === 'Array' ? 'array' : tag === 'object' || tag === 'native' ? 'object' : 'allocation';
		const from = nodes.push({ type: root ? 'GC Roots' : className, kind: nodeKind, address: '@' + uint(raw[i + id]), size: uint(raw[i + size]), root }) - 1;
		const end = cursor + uint(raw[i + count]) * ef.length;
		check(end <= links.length);
		while (cursor < end) {
			const to = uint(links[cursor + target]) / nf.length;
			check(Number.isInteger(to) && to < snapshot.node_count);
			const tag = at(et[kind], links[cursor + kind]);
			const index = uint(links[cursor + key]);
			const label = tag === 'element' ? '[' + index + ']' : tag === 'property' || tag === 'context' ? identifier(at(strings, index), tag) : identifier(tag, 'reference');
			edges.push({ from, to, label, strength: tag === 'weak' ? 'weak' : tag === 'shortcut' ? 'shortcut' : undefined });
			cursor += ef.length;
		}
	}
	check(cursor === links.length);
	return { source: 'v8', nodes, edges, partial: false };
}

function webkit({ type, version, nodes: raw, edges: links, nodeClassNames, edgeTypes, edgeNames }) {
	check(version === 3 && (type === 'Inspector' || type === 'GCDebugging'));
	const width = type === 'Inspector' ? 4 : 7;
	checkSize(raw.length / width, links.length / 4);
	const ids = new Map(), nodes = [], edges = [];
	for (let i = 0; i < raw.length; i += width) {
		const id = uint(raw[i]);
		check(!ids.has(id));
		ids.set(id, nodes.length);
		const name = identifier(at(nodeClassNames, raw[i + 2]), 'Object');
		const kind = id === 0 ? 'group' : name === 'Function' ? 'closure' : name === 'Array' ? 'array' : 'object';
		nodes.push({ type: id === 0 ? 'GC Roots' : name, kind, address: '@' + id, size: uint(raw[i + 1]), root: id === 0 });
	}
	check(ids.has(0));
	for (let i = 0; i < links.length; i += 4) {
		const from = ids.get(links[i]), to = ids.get(links[i + 1]);
		check(from !== undefined && to !== undefined);
		const tag = at(edgeTypes, links[i + 2]);
		const value = uint(links[i + 3]);
		const label = tag === 'Index' ? '[' + value + ']' : tag === 'Internal' ? 'internal' : identifier(at(edgeNames, value), 'property');
		edges.push({ from, to, label });
	}
	return { source: 'webkit', nodes, edges, partial: false };
}

function parseHeap(buffer) {
	const data = JSON.parse(buffer.toString('utf8'));
	check(Array.isArray(data?.nodes) && Array.isArray(data.edges));
	return data.snapshot?.meta ? v8(data) : webkit(data);
}

module.exports = { parseHeap };
