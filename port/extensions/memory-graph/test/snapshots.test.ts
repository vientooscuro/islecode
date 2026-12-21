import { expect, test } from 'bun:test';
const { parseHeap } = require('../lib/heap');
const { parseHprof } = require('../lib/hprof');
const { parseObjectSpace } = require('../lib/object-space');
const buffer = (data: any) => Buffer.from(JSON.stringify(data));

test('V8 metadata determines field order, target offsets and weak edges without exposing string contents', () => {
	const raw = {
		snapshot: {
			node_count: 3, edge_count: 3,
			meta: {
				node_fields: ['id', 'edge_count', 'type', 'name', 'self_size'],
				node_types: ['number', 'number', ['synthetic', 'object', 'string']],
				edge_fields: ['to_node', 'type', 'name_or_index'], edge_types: ['node', ['element', 'property', 'weak']],
			},
		},
		strings: ['', 'Alarm', 'timer', 'private contents'],
		nodes: [1, 1, 0, 0, 0, 3, 2, 1, 1, 48, 5, 0, 2, 3, 100],
		edges: [5, 0, 4, 10, 1, 2, 5, 2, 3],
	};
	const model = parseHeap(buffer(raw));
	expect(model.nodes[1]).toMatchObject({ address: '@3', type: 'Alarm', size: 48 });
	expect(model.edges.map((e: any) => [e.from, e.to, e.label])).toEqual([[0, 1, '[4]'], [1, 2, 'timer'], [1, 1, 'weak']]);
	expect(model.edges[2].strength).toBe('weak');
	expect(JSON.stringify(model)).not.toContain('private');
	raw.edges[0] = 6;
	expect(() => parseHeap(buffer(raw))).toThrow(/incomplete/);
	raw.nodes[1] = 100_000_000;
	expect(() => parseHeap(buffer(raw))).toThrow(/incomplete/);
});

test('JavaScriptCore resolves sparse IDs in both record widths and rejects missing targets', () => {
	for (const type of ['Inspector', 'GCDebugging']) {
		const extra = type === 'Inspector' ? [] : [1, 'private', 9];
		const raw = {
			version: 3, type, nodes: [0, 0, 0, 0, ...extra, 71, 64, 1, 0, ...extra],
			nodeClassNames: ['Root', 'Array'], edgeTypes: ['Property', 'Index'], edgeNames: ['alarms'],
			edges: [0, 71, 0, 0, 71, 71, 1, 6],
		};
		const model = parseHeap(buffer(raw));
		expect(model.nodes[1].kind).toBe('array');
		expect(model.edges).toEqual([{ from: 0, to: 1, label: 'alarms' }, { from: 1, to: 1, label: '[6]' }]);
		expect(JSON.stringify(model)).not.toContain('private');
		raw.edges[1] = 1;
		expect(() => parseHeap(buffer(raw))).toThrow(/incomplete/);
	}
});

test('Ruby resolves classes after instances, keeps roots and omits string values and source paths', () => {
	const rows = [
		{ type: 'ROOT', root: 'vm', references: ['0x2'] },
		{ type: 'SHAPE', address: '0x4' },
		{ type: 'OBJECT', address: '0x2', class: '0x3', references: ['0x4', '0x5'], file: '/private/name.rb' },
		{ type: 'CLASS', address: '0x3', name: 'App::Alarm' },
		{ type: 'STRING', address: '0x4', value: 'private' },
	];
	const model = parseObjectSpace(Buffer.from(rows.map(row => JSON.stringify(row)).join('\n')));
	expect(model.nodes[0].root).toBe(true);
	expect(model.nodes[1].type).toBe('App::Alarm');
	expect(model.edges.map((e: any) => e.to)).toEqual([1, 2, 3]);
	expect(model.partial).toBe(true);
	expect(JSON.stringify(model)).not.toContain('private');
});

function hprof(width: number) {
	const join = (...values: (number | Buffer)[]) => Buffer.concat(values.map(value => typeof value === 'number' ? Buffer.from([value]) : value));
	const u2 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
	const u4 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
	const id = (n: number) => width === 4 ? u4(n) : join(u4(n ? 0xffff0000 : 0), u4(n));
	const record = (kind: number, bytes: Buffer) => join(kind, u4(0), u4(bytes.length), bytes);
	const strings = ['app/Alarm', 'java/lang/ref/Reference', 'referent', 'manager', 'app/Manager'];
	const klass = (key: number, parent: number, field: number) => join(0x20, id(key), u4(0), id(parent), Buffer.alloc(5 * width),
		u4(64), u2(0), u2(0), u2(field ? 1 : 0), field ? join(id(field), 2) : Buffer.alloc(0));
	const instance = (key: number, type: number, fields: Buffer) => join(0x21, id(key), u4(0), id(type), u4(fields.length), fields);
	return join(Buffer.from('JAVA PROFILE 1.0.' + (width === 4 ? 3 : 2) + '\0'), u4(width), Buffer.alloc(8),
		record(0x1c, join(0x03, id(10), u4(1), u4(0), instance(10, 100, join(id(11), id(12))),
			instance(11, 102, Buffer.alloc(0)), 0x22, id(12), u4(0), u4(2), id(102), id(0), id(10),
			klass(100, 101, 4), klass(101, 0, 3), klass(102, 0, 0))),
		...strings.map((str, i) => record(1, join(id(i + 1), Buffer.from(str)))),
		...[1, 2, 5].map((name, i) => record(2, join(u4(i + 1), id(i + 100), u4(0), id(name)))),
		record(0x2c, Buffer.alloc(0)));
}

test('Android and HotSpot records preserve full IDs, derived field order, null slots and weak referents', () => {
	for (const width of [4, 8]) {
		const data = hprof(width);
		const model = parseHprof(data);
		expect(model.partial).toBe(false);
		expect(model.nodes[1]).toMatchObject({ type: 'app.Alarm', size: 64, address: width === 4 ? '@a' : '@ffff00000000000a' });
		expect(model.edges.filter((e: any) => e.from === 1)).toEqual([
			{ from: 1, to: 2, label: 'manager', strength: undefined }, { from: 1, to: 3, label: 'referent', strength: 'weak' },
		]);
		expect(model.edges.find((e: any) => e.from === 3)).toMatchObject({ to: 1, label: '[1]' });
		expect(() => parseHprof(data.subarray(0, data.length - 1))).toThrow(/HPROF/);
	}
});
