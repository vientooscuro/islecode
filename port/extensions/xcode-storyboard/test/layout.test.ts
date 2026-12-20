import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { layout, tableRows, collectionRows } from '../webview/layout.js';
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
	expect(cells[0]).toMatchObject({ roundTop: true, separator: true });
	expect(cells[1]).toMatchObject({ roundBottom: true, separator: false });
	expect(cells[2]).toMatchObject({ roundTop: true, roundBottom: true, separator: false });
	expect(cells[0].frame[1]).toBeGreaterThan(103);
	expect(cells[0].frame[2]).toBeLessThan(390);
	expect(cells[1].frame[1]).toBe(cells[0].frame[1] + 44);
	expect(cells[2].frame[1]).toBeGreaterThan(cells[1].frame[1] + 44);
	expect(first.children[0].frame).toEqual([0, 0, 320, 44]);
});

test('custom table views bound the rows regardless of XML insertion order', () => {
	const header = { ...make('h', [0, 0, 320, 30]), slot: 'tableHeaderView' };
	const footer = { ...make('f', [0, 0, 320, 20]), slot: 'tableFooterView' };
	const cell = { ...make('c', [0, 0, 320, 44]), tag: 'tableViewCell' };
	const table = make('table', [0, 0, 320, 600], [cell, footer, header]);
	const rows = tableRows(table, 340, 60);
	expect(rows.map((r: any) => [r.id, r.frame])).toEqual([['h', [0,60,340,30]], ['c', [0,90,340,44]], ['f', [0,134,340,20]]]);
	expect(tableRows(table, 340, 60, true).map((r: any) => r.frame)).toEqual([cell.frame, footer.frame, header.frame]);
});

test('collection flow projects both axes, background, supplementary views and insets from the document', () => {
	const frame = '<rect key="frame" x="0" y="0" width="50" height="45"/>';
	const xml = `<document targetRuntime="iOS.CocoaTouch"><objects><collectionView id="collection">${frame}
		<view key="backgroundView" id="bg">${frame}</view>
		<collectionViewFlowLayout key="collectionViewLayout" minimumLineSpacing="12" minimumInteritemSpacing="5" id="flow">
			<size key="itemSize" width="85" height="44"/>
			<inset key="sectionInset" minX="8" maxX="10" minY="4" maxY="6"/>
			<size key="headerReferenceSize" width="24" height="30"/>
			<size key="footerReferenceSize" width="16" height="22"/>
		</collectionViewFlowLayout>
		<cells>${['a','b','c'].map(id => `<collectionViewCell id="${id}">${frame}</collectionViewCell>`).join('')}</cells>
		<collectionReusableView key="sectionHeaderView" id="header">${frame}</collectionReusableView>
		<collectionReusableView key="sectionFooterView" id="footer">${frame}</collectionReusableView>
		</collectionView></objects></document>`;
	const frames = (input: string) => {
		const doc = openDocument(input);
		const node = sceneOutline(doc, { id: 'scene', objects: doc.topLevel, xib: true }).objects[0];
		return Object.fromEntries(collectionRows(node, 200, 120, 6).map((r: any) => [r.id, r.frame]));
	};
	expect(frames(xml)).toMatchObject({ bg: [0,0,200,120], header: [0,6,200,30], a: [8,40,85,44], b: [105,40,85,44], c: [8,96,85,44], footer: [0,146,200,22] });
	expect(frames(xml.replace('id="flow"', 'id="flow" scrollDirection="horizontal"'))).toMatchObject({
		header: [0,6,24,114], a: [32,10,85,44], b: [32,70,85,44], c: [129,10,85,44], footer: [224,6,16,114],
	});
});

test('scroll content and keyboard guides constrain children independently of the scroll frame', () => {
	const guide = (id: string, key: string) => ({ id, kind: 'guide', guide: key, children: [] });
	const view = make('root', [0, 0, 360, 700], [
		guide('keyboard', 'keyboard'), make('button', [12, 100, 50, 44]),
		{ ...make('scroll', [10, 80, 340, 320], [
			guide('frame', 'frameLayoutGuide'), guide('content', 'contentLayoutGuide'), make('body', [9, 3, 80, 680]),
		], [
			eq('body', 'leading', 10, 'content', 'leading'), eq('body', 'top', 0, 'content', 'top'),
			eq('body', 'width', -20, 'frame', 'width'), eq('body', 'bottom', 0, 'content', 'bottom'),
			eq('body', 'height', 680),
		]), tag: 'scrollView' },
	], [eq('button', 'bottom', -10, 'keyboard', 'top')]);
	const open = layout(view, 360, 700, { bottom: 34, keyboard: 290 });
	expect(open.issues).toEqual([]);
	expect(open.frames.get('button')).toEqual([12, 356, 50, 44]);
	expect(open.frames.get('body')).toEqual([10, 0, 320, 680]);
	expect(open.frames.get('scroll')).toEqual([10, 80, 340, 320]);
	expect(open.guideSizes.get('content')).toEqual([340, 680]);
	expect(open.frames.has('content')).toBe(false);
	expect(layout(view, 360, 700, { bottom: 34 }).frames.get('button')).toEqual([12, 612, 50, 44]);
});

test('placeholder dimensions compete with constraints by content hugging and compression priority', () => {
	const doc = openDocument(`<document targetRuntime="iOS.CocoaTouch"><objects><view id="root">
		<rect key="frame" width="300" height="540"/><subviews><view id="a" placeholderIntrinsicWidth="180" placeholderIntrinsicHeight="55">
			<rect key="frame" x="10" y="60" width="10" height="20"/>
		</view></subviews></view></objects></document>`);
	const node = sceneOutline(doc, { id: 'scene', objects: doc.topLevel, xib: true }).objects[0];
	const frame = () => layout(node, 300, 540).frames.get('a');
	expect(frame()).toEqual([10, 60, 180, 55]);
	node.constraints.push(eq('a', 'width', 100, undefined, undefined, { priority: 500 }), eq('a', 'height', 80, undefined, undefined, { priority: 500 }));
	expect(frame()).toEqual([10, 60, 180, 80]);
	node.constraints[0].priority = 1000;
	expect(frame()).toEqual([10, 60, 100, 80]);
});

test('inset references affect collection cells across the scroll axis without shrinking the background', () => {
	const cell = { ...make('cell', [0, 0, 20, 53]), tag: 'collectionViewCell' };
	const bg = { ...make('bg', [0, 0, 30, 30]), slot: 'backgroundView' };
	const row = (reference: string) => collectionRows(make('list', [0, 0, 600, 300], [cell, bg], [], {
		flow: { reference, inset: [12, 4, 12, 4] }, margins: { left: 18, right: 18 },
	}), 600, 300, 0, { left: 44, right: 44 });
	expect(row('contentInset')[1].frame[0]).toBe(12);
	expect(row('safeArea')[1].frame[0]).toBe(56);
	expect(row('layoutMargins')[1].frame[0]).toBe(74);
	expect(row('safeArea')[0].frame).toEqual([0,0,600,300]);
});

test('a conflict cannot collapse an otherwise selectable view to zero height', () => {
	const title = make('title', [12, 16, 70, 24]);
	const button = make('button', [12, 60, 80, 34]);
	const scene = make('root', [0, 0, 200, 300], [title, button], [
		eq('title', 'top', 16, 'root', 'top'),
		eq('button', 'top', 20, 'title', 'bottom'),
		eq('title', 'top', 0, 'button', 'top', { id: 'impossible' }),
	]);
	const { frames, issues } = layout(scene, 200, 300);
	expect(issues).toEqual([{ id: 'impossible', reason: 'conflict' }]);
	expect(frames.get('title')).toEqual(title.frame);
	expect(frames.get('button')).toEqual(button.frame);
	scene.constraints = [eq('title', 'height', 0)];
	expect(layout(scene, 200, 300).frames.get('title')?.[3]).toBe(0);
});

test('collection prototypes wrap by individual sizes and the deepest cell controls the next row', () => {
	const cell = (id: string, draw: any = {}) => ({ ...make(id, [0, 0, 72, 42], [], [], draw), tag: 'collectionViewCell' });
	const children = [
		cell('a', { customSize: [127, 48] }), cell('b', { automatic: true }), cell('c'),
		{ ...make('footer', [0,0,140,16]), slot: 'sectionFooterView' },
	];
	const draw = { flow: { spacing: 8, line: 6, item: [64, 36], estimated: [90, 60] } };
	const collection = make('collection', [0, 0, 205, 240], children, [], draw);
	const rows = (width: number) => collectionRows(collection, width, 240).map((x: any) => x.frame);
	expect(rows(205)).toEqual([[0, 0, 127, 48], [0, 54, 90, 60], [141, 66, 64, 36], [0, 114, 205, 16]]);
	expect(rows(225)).toEqual([[0, 6, 127, 48], [135, 0, 90, 60], [0, 66, 64, 36], [0, 102, 225, 16]]);
	Object.assign(draw.flow, { horizontal: true, automatic: true, estimated: undefined });
	expect(rows(225)).toEqual([[0, 0, 127, 48], [27.5, 102, 72, 42], [27.5, 198, 72, 42], [127, 0, 140, 240]]);
});

test('Full Screen prototypes use the mask edges, spacing and corner radius in Design without changing document frames', () => {
	const frame = '<rect key="frame" x="0" y="0" width="50" height="50"/>';
	const doc = openDocument(`<document targetRuntime="AppleTV"><objects><collectionView id="collection">${frame}
		<collectionViewFullScreenLayout key="collectionViewLayout" cornerRadius="30" interitemSpacing="12" id="full">
			<edgeInsets key="maskInset" top="2" bottom="8" left="14" right="20"/>
		</collectionViewFullScreenLayout>
		<cells>${['a','b'].map(id => `<collectionViewFullScreenCell id="${id}">${frame}</collectionViewFullScreenCell>`).join('')}</cells>
	</collectionView></objects></document>`);
	const grid = sceneOutline(doc, { id: 'scene', objects: doc.topLevel, xib: true }).objects[0];
	const rows = collectionRows(grid, 300, 160, 6);
	expect(rows.map(row => row.frame)).toEqual([[14, 8, 266, 144], [14, 164, 266, 144]]);
	expect(rows[0].draw.radius).toBe(30);
	expect(grid.children.find(item => item.id === 'a').frame).toEqual([0, 0, 50, 50]);
});
