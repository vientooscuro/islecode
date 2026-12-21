'use strict';
// OpenJDK heapDumper.cpp and LeakCanary HprofRecordReader: an instance
// stores each class's fields in order, starting at the most derived class.
const { identifier, MAX_NODES, MAX_EDGES, GraphError } = require('./limits');
const TYPES = { 4: 'boolean', 5: 'char', 6: 'float', 7: 'double', 8: 'byte', 9: 'short', 10: 'int', 11: 'long' };
const WIDTHS = [0, 0, 0, 0, 1, 2, 4, 8, 1, 2, 4, 8];
const ROOTS = new Map([
	[0xff, 'Unknown Root'], [1, 'JNI Global'], [2, 'JNI Local'], [3, 'Java Frame'], [4, 'Native Stack'],
	[5, 'Sticky Class'], [6, 'Thread Block'], [7, 'Monitor'], [8, 'Thread'],
	[0x89, 'Interned String'], [0x8a, 'Finalizing'], [0x8b, 'Debugger'], [0x8c, 'Reference Cleanup'],
	[0x8d, 'VM Internal'], [0x8e, 'JNI Monitor'],
]);

function check(ok) {
	if (!ok) throw new GraphError('Unsupported or incomplete HPROF heap dump.');
}

function budget(ok) {
	if (!ok) throw new GraphError('This HPROF file has too many objects or references. Capture a smaller heap dump.');
}

function typeName(name) {
	if (!name) return 'Object';
	const depth = name.match(/^\[*/)[0].length;
	const type = depth ? name.slice(depth).replace(/^L(.*);$/, '$1') : name;
	const primitive = depth && ({ B: 'byte', C: 'char', D: 'double', F: 'float', I: 'int', J: 'long', S: 'short', Z: 'boolean' })[type];
	return (primitive || identifier(type.replaceAll('/', '.'), 'Object')) + '[]'.repeat(Math.min(depth, 8));
}

function parseHprof(data) {
	let offset = 0, end = data.length;
	function take(n) {
		check(n >= 0 && offset + n <= end);
		offset += n;
		return offset - n;
	}
	const u1 = () => data[take(1)];
	const u2 = () => data.readUInt16BE(take(2));
	const u4 = () => data.readUInt32BE(take(4));
	check(/^JAVA PROFILE 1\.0\.[123]\0$/.test(data.toString('latin1', take(19), 19)));
	const width = u4();
	check(width === 4 || width === 8);
	const id = width === 4 ? () => BigInt(u4()) : () => data.readBigUInt64BE(take(8));
	take(8);
	function size(type) {
		if (type === 2) return width;
		check(WIDTHS[type]);
		return WIDTHS[type];
	}

	const names = new Map(), loads = new Map(), classes = new Map(), ids = new Map();
	const nodes = [{ kind: 'group', type: 'GC Roots', root: true }], edges = [], instances = [];
	let partial = false, fields = 0;
	function add(key, kind, type, size) {
		budget(nodes.length < MAX_NODES);
		check(key && !ids.has(key));
		ids.set(key, nodes.length);
		return nodes.push({ kind, type, address: '@' + key.toString(16), size }) - 1;
	}
	function link(from, key, label, strength) {
		if (!key) return;
		budget(edges.length < MAX_EDGES);
		edges.push({ from, to: key, label, strength });
	}
	function readClass() {
		const key = id(), from = add(key, 'group', key);
		take(4);
		const parent = id();
		link(from, parent, 'superclass');
		link(from, id(), 'classLoader');
		take(4 * width);
		const bytes = u4();
		for (let i = u2(); i > 0; i--) { take(2); take(size(u1())); }
		for (let i = u2(); i > 0; i--) {
			const name = id(), tag = u1();
			if (tag === 2) link(from, id(), name);
			else take(size(tag));
		}
		const layout = [];
		for (let i = u2(); i > 0; i--) {
			budget(++fields <= MAX_EDGES);
			const name = id(), tag = u1();
			layout.push({ name, ref: tag === 2, bytes: size(tag) });
		}
		classes.set(key, { layout, bytes, parent });
	}
	function heapRecord(tag) {
		if (ROOTS.has(tag)) {
			link(0, id(), ROOTS.get(tag));
			if (tag === 1) take(width);
			else if (tag === 2 || tag === 3 || tag === 8 || tag === 0x8e) take(8);
			else if (tag === 4 || tag === 6) take(4);
		} else if (tag === 0x20) {
			readClass();
		} else if (tag === 0x21) {
			const key = id();
			take(4);
			const klass = id(), length = u4();
			const from = add(key, 'object', klass);
			instances.push({ from, klass, at: take(length), length });
		} else if (tag === 0x22) {
			const key = id();
			take(4);
			const count = u4(), from = add(key, 'array', id(), count * width);
			check(count * width <= end - offset);
			for (let i = 0; i < count; i++) link(from, id(), '[' + i + ']');
		} else if (tag === 0x23 || tag === 0xc3) {
			const key = id();
			take(4);
			const count = u4(), type = u1();
			check(TYPES[type]);
			const bytes = count * size(type);
			add(key, 'array', TYPES[type] + '[]', bytes);
			if (tag !== 0xc3) take(bytes);
		} else if (tag === 0xfe) take(4 + width); // Android heap info
		else if (tag === 0x90) take(width); // Unreachable is not a GC root.
		else check(false);
	}

	while (offset < data.length) {
		const tag = u1();
		take(4);
		const length = u4();
		end = offset + length;
		check(end <= data.length);
		if (tag === 1) {
			const key = id();
			budget(names.size < MAX_EDGES);
			if (end - offset <= 240) names.set(key, data.toString('utf8', offset, end));
		} else if (tag === 2) {
			take(4);
			const key = id();
			take(4);
			budget(loads.size < MAX_NODES);
			loads.set(key, id());
		} else if (tag === 0x0c || tag === 0x1c) {
			while (offset < end) heapRecord(u1());
		}
		offset = end;
		end = data.length;
	}
	check(nodes.length > 1);

	// Parallel dumps can place class and string definitions after their instances.
	const types = new Map();
	for (const [klass, name] of loads) types.set(klass, typeName(names.get(name)));
	for (const node of nodes) {
		if (typeof node.type !== 'bigint') continue;
		const type = types.get(node.type) ?? 'Object';
		if (node.kind === 'object') node.size = classes.get(node.type)?.bytes;
		node.type = node.kind === 'group' ? type + '.class' : type;
	}
	for (const { from, klass, at, length } of instances) {
		offset = at;
		end = offset + length;
		let depth = 0, owner = klass;
		while (owner) {
			check(++depth <= 256);
			const info = classes.get(owner);
			if (!info) { partial = true; break; }
			for (const field of info.layout) {
				if (!field.ref) { take(field.bytes); continue; }
				const weak = types.get(owner) === 'java.lang.ref.Reference' && names.get(field.name) === 'referent';
				link(from, id(), field.name, weak ? 'weak' : undefined);
			}
			owner = info.parent;
		}
		if (offset !== end) partial = true;
	}
	let n = 0;
	for (const edge of edges) {
		const to = ids.get(edge.to);
		if (to === undefined) { partial = true; continue; }
		edge.to = to;
		if (typeof edge.label === 'bigint') edge.label = identifier(names.get(edge.label), 'field');
		edges[n++] = edge;
	}
	edges.length = n;
	return { source: 'hprof', nodes, edges, partial };
}

module.exports = { parseHprof };
