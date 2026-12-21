'use strict';
// Ruby ext/objspace/objspace_dump.c emits one JSON object per line, omits the
// class from "references", and writes shape metadata separately from objects.
const { GraphError, identifier, MAX_NODES, MAX_EDGES } = require('./limits');
const pointer = value => typeof value === 'string' && /^0x[\da-f]{1,16}$/i.test(value);

function check(valid) {
	if (!valid) throw new GraphError('Unsupported or incomplete Ruby ObjectSpace dump.');
}

function parseObjectSpace(data) {
	const ids = new Map(), classes = new Map(), nodes = [], edges = [];
	let offset = 0, partial = false;
	for (; offset < data.length;) {
		let end = data.indexOf(10, offset);
		if (end === -1) end = data.length;
		const line = data.toString('utf8', offset, end).trim();
		offset = end + 1;
		if (!line) continue;
		const item = JSON.parse(line);
		check(typeof item?.type === 'string' && /^[A-Z_]{2,30}$/.test(item.type));
		if (item.type === 'SHAPE' || item.type === 'NONE') continue;
		const root = item.type === 'ROOT', from = nodes.length;
		const refs = item.references ?? [];
		check(Array.isArray(refs) && (root ? typeof item.root === 'string' : pointer(item.address) && !ids.has(item.address)));
		if (from >= MAX_NODES || edges.length + refs.length + (item.class ? 1 : 0) > MAX_EDGES) {
			throw new GraphError('This Ruby dump has too many objects or references. Capture a smaller heap.');
		}
		if (!root) ids.set(item.address, from);
		const klass = item.type === 'MODULE' || item.type === 'CLASS';
		const kind = root || klass ? 'group' : item.type === 'ARRAY' ? 'array' : item.type === 'OBJECT' || item.type === 'DATA' ? 'object' : 'allocation';
		let type = item.type;
		if (root) type = 'Root · ' + identifier(item.root, 'GC');
		if (klass && identifier(item.name)) {
			classes.set(item.address, item.name);
			type = item.name + ' (' + item.type.toLowerCase() + ')';
		}
		const size = item.memsize;
		check(size == null || Number.isSafeInteger(size) && size >= 0);
		nodes.push({ type, kind, root, address: root ? undefined : item.address, size });
		if (item.class) {
			check(pointer(item.class));
			edges.push({ from, to: item.class, label: 'class' });
		}
		for (const to of refs) {
			check(pointer(to));
			edges.push({ from, to, label: '' });
		}
	}
	check(ids.size > 0);
	let count = 0;
	for (const edge of edges) {
		const object = nodes[edge.from];
		if (edge.label === 'class' && object.kind !== 'group' && classes.has(edge.to)) object.type = classes.get(edge.to);
		const to = ids.get(edge.to);
		if (to === undefined) { partial = true; continue; }
		edge.to = to;
		edges[count++] = edge;
	}
	edges.length = count;
	return { source: 'ruby', nodes, edges, partial: partial || !nodes.some(node => node.root) };
}

module.exports = { parseObjectSpace };
