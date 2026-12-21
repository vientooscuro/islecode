import { expect, test } from 'bun:test';
const { Explorer } = require('../lib/explorer');
const { Graph } = require('../lib/graph');

const object = (type: string, id: number) => ({ type, kind: 'object', address: '0x' + id.toString(16) });
const edge = (from: number, to: number, label: string, strength = 'strong') => ({ from, to, label, strength });
const sample = () => ({
	source: 'apple', partial: false, selected: 2,
	nodes: [
		{ type: 'Global', kind: 'group', root: true }, object('Manager', 1), object('Alarm', 2),
		object('Alarm', 3), object('Timer', 4), object('Owner', 5), object('Nested', 6),
	],
	edges: [
		edge(0, 1, 'shared'), edge(1, 2, 'alarm'), edge(1, 2, 'alias'), edge(1, 3, 'other'),
		edge(2, 4, 'timer'), edge(4, 6, 'handler'), edge(6, 2, '[capture]'), edge(4, 2, 'owner'),
		edge(2, 1, 'manager', 'weak'), edge(0, 2, 'shortcut', 'shortcut'), edge(3, 1, 'probe', 'conservative'),
		edge(3, 1, 'unowned', 'unowned'), edge(5, 5, 'self'),
	],
});

test('root and cycle traces follow real fields, exclude non-owning shortcuts and distinguish parallel edges', () => {
	const graph = new Graph(sample());
	expect(graph.summary.cycleCount).toBe(4);
	expect(graph.trace(2, 'path', 0).rows.map((r: any) => [r.id, r.label])).toEqual([[0, undefined], [1, 'shared'], [2, 'alarm']]);
	expect(graph.trace(2, 'loop', 0).rows.map((r: any) => r.id)).toEqual([2, 4, 2]);
	expect(graph.trace(6, 'loop', 0).rows.map((r: any) => r.id)).toEqual([6, 2, 4, 6]);
	expect(graph.trace(5, 'loop', 0).rows.map((r: any) => r.id)).toEqual([5, 5]);
	expect(graph.scene(5, true).edges).toHaveLength(1);
	expect(graph.scene(5, true).edges[0].count).toBe(1);
	const scene = graph.scene(2, false);
	expect(scene.incoming.rows.map((r: any) => r.label)).toEqual(['alarm', 'alias', '[capture]', 'owner', 'shortcut']);
	expect(scene.outgoing.rows.map((r: any) => r.inCycle)).toEqual([true, false]);
	expect(scene.edges.find((r: any) => r.label === 'alarm').count).toBe(2);
	expect(scene.edges.map((r: any) => r.strength)).not.toContain('weak');
	expect(graph.scene(2, true).edges.map((r: any) => r.strength)).toContain('weak');
});

test('navigation keeps history through hidden matches, reloads and invalid messages', () => {
	const explorer = new Explorer(sample());
	const query = (type: string, data = {}) => explorer.request({ type, ...data });
	const field = query('filter', { text: 'ALIAS', cycles: false }).outline;
	expect(field.matches).toBe(1);
	expect(field.rows[1].id).toBe(2);
	expect(query('filter', { text: 'Alarm', cycles: true }).outline.matches).toBe(1);
	expect(query('filter', { text: '0x3', cycles: false }).outline.rows[1].id).toBe(3);
	expect(query('filter', { text: 'missing', cycles: false }).outline.total).toBe(0);
	expect(query('select', { id: 4 }).query).toBe('');
	expect(query('back').scene.id).toBe(2);
	expect(query('forward').scene.id).toBe(4);
	expect(query('ready').scene.id).toBe(4);
	query('back');
	expect(query('select', { id: 6 }).forward).toBe(false);
	for (const bad of [-1, 1.2, false, '1', 99]) expect(query('select', { id: bad })).toBeUndefined();
	expect(query('refs', { id: 4, side: 'incoming', start: 0 })).toBeUndefined();
	expect(query('open', { file: '/other' })).toBeUndefined();
	expect(query('ready').scene.id).toBe(6);
});

test('a deep heap and a highly shared object keep the outline, traces and neighbors bounded', () => {
	const n = 20000;
	const nodes = Array.from({ length: n }, (_, i) => ({ ...object('Fixture', i), root: i === 0 }));
	const edges = Array.from({ length: n - 1 }, (_, i) => edge(i, i + 1, 'next'));
	for (let i = 1; i <= 95; i++) edges.push(edge(i, n - 1, 'also'));
	const explorer = new Explorer({ source: 'hprof', selected: n - 2, nodes, edges });
	const view = explorer.request({ type: 'ready' });
	expect(view.outline.total).toBe(n + 1);
	expect(view.outline.rows.length).toBeLessThan(200);
	expect(view.outline.rows.at(-1).id).toBe(n - 1);
	const tall = explorer.request({ type: 'rows', start: 42, limit: 250 }).outline;
	expect(tall.rows.at(-1).id).toBe(290);
	expect(explorer.request({ type: 'rows', start: 0, limit: n }).outline.rows).toHaveLength(512);
	expect(view.scene.cropped).toBe(true);
	const page = explorer.request({ type: 'refs', id: n - 2, side: 'path', start: 64 }).page;
	expect(page.rows[0].id).toBe(64);
	expect(page.total).toBe(n - 1);
	const scene = explorer.request({ type: 'select', id: n - 1 }).scene;
	expect(scene.moreIn).toBe(91);
	expect(scene.incoming.total).toBe(96);
	expect(scene.nodes.some((node: any) => node.root)).toBe(true);
	const last = explorer.request({ type: 'refs', id: n - 1, side: 'incoming', start: 64 }).page;
	expect(last.rows.at(-1).id).toBe(95);
	expect(explorer.request({ type: 'group', group: 0, start: n }).outline.total).toBe(1);
});

test('an outgoing peer on the root path closes a cycle without hiding the root', () => {
	const graph = new Graph({
		nodes: ['Root', 'Owner', 'Worker', 'Closure'].map((name, i) => ({ ...object(name, i), root: !i })),
		edges: [1, 2, 3, 1].map((to, from) => edge(from, to, 'member')),
	});
	const scene = graph.scene(3, false);
	expect(scene.nodes.sort((a: any, b: any) => a.column - b.column).map((node: any) => node.type)).toEqual(['Root', 'Owner', 'Worker', 'Closure']);
	expect(scene.edges.map((e: any) => [e.from, e.to])).toContainEqual([3, 1]);
	expect(scene.cropped).toBe(false);
});

test('a late field locates its inspector page and an offscreen heading stays keyboard reachable', () => {
	const nodes = Array.from({ length: 250 }, (_, id) => object('Task', id));
	const edges = Array.from({ length: 32 }, (_, id) => edge(249, 0, 'item' + id));
	edges.push(edge(249, 1, 'last'));
	const view = new Explorer({ nodes, edges, selected: 249 }).view();
	expect(view.outline.start).toBeGreaterThan(0);
	expect(view.outline.rows.at(-1).parentRow).toBe(0);
	expect(view.scene.edges.find((e: any) => e.label === 'last').position).toBe(view.scene.outgoing.limit);
});
