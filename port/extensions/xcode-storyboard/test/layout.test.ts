import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { layout, tableRows } from '../webview/layout.js';
import { openDocument } from '../lib/model.js';
import { sceneOutline } from '../lib/outline.js';

const make = (id: string, frame: number[], children: any[] = [], constraints: any[] = [], draw = {}) =>
	({ id, frame, draw, tag: 'view', children, constraints });
const eq = (first: string, firstAttribute: string, constant = 0, second?: string, secondAttribute?: string, options = {}) =>
	({ id: first + firstAttribute, first, firstAttribute, constant, second, secondAttribute, ...options });

test('changes in safe area and constants propagate through siblings, stacks and center anchors without writing saved frames', () => {
	const doc = openDocument(readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8'));
	const root = sceneOutline(doc, doc.scenes[1]).objects[0].children.find((node: any) => node.id === 'Hvw-01-abc');
	const regular = layout(root, 393, 852, { top: 103, bottom: 34 });
	expect(regular.issues).toEqual([]);
	expect(regular.frames.get('Ttl-lb-001')).toEqual([16, 119, 361, 29]);
	root.constraints[0].constant = 28;
	const rotated = layout(root, 852, 393, { top: 32, left: 59, right: 59, bottom: 21 });
	expect(rotated.frames.get('Ttl-lb-001')).toEqual([75, 60, 702, 29]);
	const button = rotated.frames.get('Btn-01-xyz');
	expect(button[0] + button[2] / 2).toBe(426);
	expect(button[1]).toBe(109);
	expect(rotated.frames.get('Stk-01-mno')).toEqual([75, 109 + button[3] + 20, 702, 50]);
	expect(root.children[0].frame).toEqual([16, 119, 361, 29]);
});

test('converts between coordinate systems, enforces a stronger bound and respects aspect ratio and priority', () => {
	const leaf = make('leaf', [0, 0, 18, 19]);
	const parent = make('parent', [20, 22, 200, 300], [leaf]);
	const top = make('root', [0, 0, 320, 480], [parent], [
		eq('leaf', 'centerX', 0, 'root', 'centerX'),
		eq('leaf', 'top', 8, 'parent', 'topMargin'),
		eq('leaf', 'width', 80, undefined, undefined, { priority: 300 }),
		eq('leaf', 'width', 160, undefined, undefined, { relation: 'greaterThanOrEqual', priority: 800 }),
		eq('leaf', 'height', 0, 'leaf', 'width', { multiplier: '9:16' }),
		eq('leaf', 'height', 14, undefined, undefined, { isActive: false }),
	]);
	const projected = layout(top, 320, 480);
	expect(projected.issues).toEqual([]);
	expect(projected.frames.get('leaf')).toEqual([60, 16, 160, 90]);
});

test('hidden stack members use no spacing, equal slots fill the available width, and exclusions do not produce conflicts', () => {
	const a = make('a', [0, 0, 20, 20]);
	const b = make('b', [22, 0, 20, 20], [], [], { hidden: true });
	const c = make('c', [44, 0, 20, 20]);
	const d = { ...make('d', [44, 0, 20, 20]), excluded: true };
	const root = { ...make('root', [0, 0, 100, 48], [a, b, c, d], [eq('d', 'height', 0)], { distribution: 'fillEqually', spacing: 8 }), tag: 'stackView' };
	const { frames, issues } = layout(root, 212, 64);
	expect(frames.get('a')).toEqual([0, 0, 102, 64]);
	expect(frames.get('c')).toEqual([110, 0, 102, 64]);
	expect(frames.has('d')).toBe(false);
	expect(issues).toEqual([]);
});

test('reports contradictory required constraints, bounds the solver, and leaves unsupported shapes intact', () => {
	const a = make('a', [0, 0, 20, 20]);
	const root = make('root', [0, 0, 100, 120], [a], [
		eq('a', 'height', 33), eq('a', 'height', 22, undefined, undefined, { id: 'conflict' }),
		eq('a', 'width', 0, 'root', 'height', { id: 'invalid', multiplier: '11:0' }),
	]);
	const { frames, issues } = layout(root, 100, 120);
	expect(frames.get('a')).toEqual([0, 0, 20, 33]);
	expect(issues.map((v: any) => v.id).sort()).toEqual(['conflict', 'invalid']);
	root.children = Array.from({ length: 3000 }, (_, i) => make(String(i), [1, 2, 10, 10]));
	expect(layout(root, 320, 480).issues[0].reason).toBe('budget');
});

test('table rows follow section order and the safe area even when the saved cell frames overlap', () => {
	const cell = (id: string) => ({ ...make(id, [0, 0, 320, 44]), tag: 'tableViewCell' });
	const first = { tag: 'tableViewSection', id: 's1', draw: { header: 'A' }, children: [cell('a'), cell('b')] };
	const next = { tag: 'tableViewSection', id: 's2', draw: { footer: 'Notes' }, children: [cell('c')] };
	const table = { ...make('table', [0, 0, 320, 600], [first, next]), tag: 'tableView', draw: { style: 'insetGrouped' } };
	const rows = tableRows(table, 390, 103);
	const cells = rows.filter((row: any) => row.tag === 'tableViewCell');
	expect(cells.map((row: any) => row.id)).toEqual(['a', 'b', 'c']);
	expect(cells[0].frame[1]).toBeGreaterThan(103);
	expect(cells[0].frame[2]).toBeLessThan(390);
	expect(cells[1].frame[1]).toBe(cells[0].frame[1] + 44);
	expect(cells[2].frame[1]).toBeGreaterThan(cells[1].frame[1] + 44);
	expect(first.children[0].frame).toEqual([0, 0, 320, 44]);
});
