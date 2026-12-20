import { expect, test } from 'bun:test';

const { readHierarchy, MAX_CONSTRAINTS } = require('../lib/hierarchy-model');
const view = (address: string, extra = {}) => ({ kind: 'view', class: 'UIView', address, ...extra });
const first = view('0x2');
const second = view('0x3');
const rule = {
	address: '0x81', first: 'UIView 0x2', firstAttribute: 7, second: 'UIView 0x3', secondAttribute: 7,
	relation: 1, multiplier: 2, constant: 40, priority: 1000, active: true, identifier: 'Minimum',
};

test('only a captured controller root owns its subtree, including nested controllers and their layers', () => {
	const { nodes } = readHierarchy({ windows: [view('0x1', { windowRootView: '0x2', children: [
		view('0x2', { controller: 'Container 0x12', isControllerView: true, children: [
			view('0x3', { controller: 'Child 0x13', isControllerView: true, parentControllerView: '0x2', children: [
				view('0x4', { children: [{ kind: 'layer' }] }),
			] }),
		] }),
		view('0x5'),
	] })] });
	expect(nodes[0].windowRoot).toBe(1);
	expect(nodes[2].parentControllerRoot).toBe(1);
	expect(nodes.map((node: any) => node.controllerRoot)).toEqual([undefined, 1, 2, 2, 2, undefined]);
	expect(nodes[4].controller).toBe('Child 0x13');
	expect(nodes[5].controller).toBeUndefined();
});

test('a constraint links both views, its installation and a conflicting reversed inequality on another node', () => {
	const reverse = {
		...rule, address: '0x82', first: rule.second, second: rule.first, multiplier: 0.5, constant: -10, identifier: 'Reverse',
	};
	const { nodes } = readHierarchy({ windows: [view('0x1', { constraints: [rule], children: [
		view('0x2', { layoutConstraints: [rule, rule] }), view('0x3', { constraints: [reverse] }),
	] })] });
	const item = nodes[0].constraints[0];
	expect([item.firstNode, item.secondNode, item.owner]).toEqual([1, 2, 0]);
	expect(nodes[1].layoutConstraints).toHaveLength(1);
	expect(nodes[1].layoutConstraints[0].owner).toBe(0);
	expect(nodes[2].relatedConstraints).toEqual([{ node: 0, index: 0 }]);
	expect(nodes[1].relatedConstraints).toEqual([{ node: 2, index: 0 }]);
	expect(nodes.map((node: any) => node.conflict)).toEqual([true, true, true]);
	expect(item.conflictWith).toEqual({ node: 2, index: 0 });
	expect(nodes[2].constraints[0].conflictWith).toEqual({ node: 0, index: 0 });
});

test('a layout guide navigates to its owning view without treating the view as the constrained item', () => {
	const guide = { ...rule, first: 'UILayoutGuide 0xa', firstGuideOwner: '0x2', firstAttribute: 1, secondAttribute: 1 };
	const peer = { ...guide, address: '0x82', relation: -1, constant: 10, first: 'UILayoutGuide 0xb' };
	const { nodes } = readHierarchy({ windows: [view('0x1', { constraints: [guide, peer], children: [first, second] })] });
	expect(nodes[0].constraints.map((c: any) => c.firstNode)).toEqual([1, 1]);
	expect(nodes[0].conflict).toBe(false);
});

test('an affecting-only bound identifies its own card without guessing an installation site', () => {
	const { nodes } = readHierarchy({ windows: [view('0x1', { children: [
		view('0x2', { layoutConstraints: [rule] }),
		view('0x3', { layoutConstraints: [{ ...rule, address: '0x82', relation: -1, constant: 30 }] }),
	] })] });
	expect(nodes[1].layoutConstraints[0].owner).toBeUndefined();
	expect(nodes[1].layoutConstraints[0].conflictWith).toEqual({ node: 2, index: 0, layout: true });
	expect(nodes[2].layoutConstraints[0].conflictWith).toEqual({ node: 1, index: 0, layout: true });
});

test('unknown guide items and self-referential controller parents are not navigation targets', () => {
	const { nodes } = readHierarchy({ windows: [view('0x1', {
		constraints: [{ ...rule, first: '', firstGuideOwner: '0x2' }],
		children: [view('0x2', { isControllerView: true, controller: 'Controller 0x13', parentControllerView: '0x2' })],
	})] });
	expect(nodes[0].constraints[0].firstNode).toBeUndefined();
	expect(nodes[1].parentControllerRoot).toBeUndefined();
});

test('invalid constraints, optional bounds, duplicate views and foreign windows never fabricate links or conflicts', () => {
	const invalid = { toString: [] };
	const bad = [
		{ priority: undefined }, { priority: 999 }, { relation: -2 }, { active: undefined }, { active: false },
		{ first: invalid }, { first: 'UIView 0xdead invalid' }, { constant: NaN }, { firstAttribute: -1 }, { multiplier: 0 },
	];
	const constraints = [rule, ...bad.map((change, i) => ({ ...rule, address: '0x9' + i, relation: -1, constant: 3, ...change }))];
	const { nodes } = readHierarchy({ windows: [
		view('0x1', { constraints, children: [first, first, { kind: 'layer', address: '0x3' }] }),
		view('0x3', { constraints: [{ ...rule, relation: -1, constant: 1 }] }),
	] });
	expect(nodes[0].constraints[0].firstNode).toBeUndefined();
	expect(nodes[0].constraints[0].secondNode).toBeUndefined();
	expect(nodes.some((node: any) => node.conflict)).toBe(false);
});

test('constraint work is bounded over the whole document, including inverse links', () => {
	const children = Array.from({ length: 120 }, (_, i) => view('0x' + (100 + i), {
		constraints: Array.from({ length: 100 }, (_, j) => ({ ...rule, address: '0x' + (100000 + i * 100 + j) })),
	}));
	const model = readHierarchy({ windows: [view('0x1', { children: [first, second, ...children] })] });
	expect(model.truncated).toBe(true);
	expect(model.nodes.reduce((n: number, item: any) => n + item.constraints.length, 0)).toBe(MAX_CONSTRAINTS);
	expect(model.nodes[1].relatedConstraints.length).toBeLessThanOrEqual(80);
});
