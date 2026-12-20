import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { brokenConnections, openDocument, segues } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { applyEdits, attr } from '../lib/xml.js';
import { addObject, addScene, changeTableMode, kindsFor, KINDS, SCENE_KINDS, GESTURE_KINDS } from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

function assignGestureClass(text: string, id: string) {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), 'customClass', 'DrawingGestureRecognizer'));
}

async function roundTrip(ext: 'storyboard' | 'xib', text: string) {
	const source = work.write('Library.' + ext, text);
	const serialized = join(work.dir, 'Written.' + ext);
	const compiled = join(work.dir, ext === 'storyboard' ? 'Library.storyboardc' : 'Library.nib');
	const result = await capture('xcrun', ['ibtool', '--warnings', '--errors', '--notices', '--write', serialized, '--compile', compiled, source]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(existsSync(compiled)).toBe(true);
	expect(readReport(result.stdout).issues).toEqual([]);
	const doc = openDocument(readFileSync(serialized, 'utf8'));
	expect(doc.duplicates).toBeUndefined();
	expect(brokenConnections(doc)).toEqual([]);
	return doc;
}

test.skipIf(!hasIbtool)('ibtool compiles and reopens all library kinds, nested items and controller scenes', async () => {
	let text = newStoryboard();
	const home = openDocument(text).initialViewController!;
	const ids = new Map<string, string>();
	const scenes = new Map<string, string>();
	const add = (parent: string, tag: string) => {
		const result = addObject(openDocument(text), parent, tag);
		text = applyEdits(text, result.edits);
		ids.set(tag, result.id);
		return result.id;
	};
	for (const kind of SCENE_KINDS) {
		const result = addScene(openDocument(text), kind);
		text = applyEdits(text, result.edits);
		scenes.set(kind, result.id);
	}
	for (const kind of kindsFor(openDocument(text), home)) add(home, kind);
	text = assignGestureClass(text, ids.get('gestureRecognizer')!);
	add(scenes.get('tableViewController')!, 'refreshControl');
	const rootTable = openDocument(text).objects.get(scenes.get('tableViewController')!).children.find(kid => kid.tag === 'tableView').id;
	text = applyEdits(text, changeTableMode(openDocument(text), rootTable, 'static').edits);
	const section = add(rootTable, 'tableViewSection');
	const staticRow = add(section, 'tableViewCell');
	const rowLabel = add(staticRow, 'label');
	for (const [field, title] of [['headerTitle', 'Tasks'], ['footerTitle', 'All Tasks']]) {
		const doc = openDocument(text);
		text = applyEdits(text, setField(doc, doc.objects.get(section), field, title));
	}
	add(add(ids.get('tableView')!, 'tableViewCell'), 'label');
	const gridCell = add(ids.get('collectionView')!, 'collectionViewCell');
	const cellLabel = add(gridCell, 'label');
	add(ids.get('visualEffectView')!, 'imageView');
	const navItem = add(ids.get('navigationBar')!, 'navigationItem');
	add(navItem, 'barButtonItemGroup');
	add(navItem, 'barButtonItem');
	add(navItem, 'barButtonItem');
	add(ids.get('tabBar')!, 'tabBarItem');
	const barButton = add(ids.get('toolbar')!, 'barButtonItem');
	add(barButton, 'menu');
	const buttonMenu = add(ids.get('button')!, 'menu');
	const command = add(add(buttonMenu, 'menu'), 'command');
	const alternate = add(command, 'commandAlternate');
	// collection-layout-ibtool.test.ts covers the tvOS-only full screen cell.
	expect([...ids.keys()].sort()).toEqual(KINDS.filter(kind => kind !== 'collectionViewFullScreenCell').sort());
	const doc = await roundTrip('storyboard', text);
	expect(doc.initialViewController).toBe(home);
	for (const [tag, id] of [...ids, ...scenes]) expect(doc.objects.get(id)?.tag, tag).toBe(tag);
	expect(doc.objects.get(cellLabel)?.parent.id).toBe(gridCell);
	expect(attr(doc.objects.get(rootTable).el, 'dataMode')).toBe('static');
	expect(attr(doc.objects.get(section).el, 'headerTitle')).toBe('Tasks');
	expect(attr(doc.objects.get(section).el, 'footerTitle')).toBe('All Tasks');
	expect(doc.objects.get(staticRow).parent.id).toBe(section);
	expect(doc.objects.get(rowLabel).parent.parent.id).toBe(staticRow);
	expect(doc.objects.get(command)?.parent.tag).toBe('menu');
	expect(doc.objects.get(alternate)?.parent.id).toBe(command);
	expect(segues(doc).filter(link => link.connection.kind === 'relationship')).toHaveLength(5);
	const split = scenes.get('splitViewController');
	expect(segues(doc).filter(link => link.from.id === split).map(link => link.connection.relationship).sort()).toEqual(['detailViewController', 'masterViewController']);
	expect(doc.objects.get(scenes.get('glkViewController')!).children.find(kid => attr(kid.el, 'key') === 'view')?.tag).toBe('glkView');
	expect(segues(doc).filter(link => link.connection.segueKind === 'embed')).toHaveLength(1);
	const gestures = [...doc.connections.values()].filter(link => link.property === 'gestureRecognizers');
	expect(gestures).toHaveLength(GESTURE_KINDS.length);
	for (const kind of ['tableViewController', 'collectionViewController']) {
		const controller = doc.objects.get(scenes.get(kind)!);
		const list = controller!.children.find(view => attr(view.el, 'key') === 'view')!;
		expect(list.connections.map(link => link.property).sort()).toEqual(['dataSource', 'delegate']);
	}
}, 30000);

test.skipIf(!hasIbtool)('ibtool preserves inspector counts, identities and reuse identifiers across a storyboard rewrite', async () => {
	let doc = openDocument(newStoryboard());
	const update = (edits: any[]) => { doc = openDocument(applyEdits(doc.text, edits)); };
	const counts: [string, string, number][] = [];
	const set = (id: string, field: string, value: number) => {
		update(setField(doc, doc.objects.get(id), field, value));
		counts.push([id, field, value]);
	};
	const list = (kind: string) => {
		const scene = addScene(doc, kind + 'Controller');
		update(scene.edits);
		return doc.objects.get(scene.id)!.children.find(item => item.tag === kind)!.id;
	};
	for (const tag of ['tabBar', 'toolbar', 'navigationBar']) {
		const bar = addObject(doc, doc.initialViewController!, tag);
		update(bar.edits);
		set(bar.id, 'itemCount', 5);
	}
	const table = list('tableView');
	const grid = list('collectionView');
	set(table, 'prototypeCount', 3);
	set(grid, 'prototypeCount', 4);
	const tableOwner = doc.objects.get(table).parent.id;
	update(setField(doc, doc.objects.get(tableOwner), 'refreshing', true));
	update(setField(doc, doc.objects.get(tableOwner), 'refreshTitle', 'Pull to Refresh'));
	const fixed = list('tableView');
	update(changeTableMode(doc, fixed, 'static').edits);
	set(fixed, 'sectionCount', 3);
	const sections = doc.objects.get(fixed)!.children.filter(kid => kid.tag === 'tableViewSection');
	set(sections[1].id, 'rowCount', 3);
	counts.push([sections[2].id, 'rowCount', 0]);
	const saved = await roundTrip('storyboard', doc.text);
	const refresh = inspect(saved, tableOwner)!.sections.flatMap(section => section.fields);
	expect(refresh.find(field => field.id === 'refreshing')?.value).toBe(true);
	expect(refresh.find(field => field.id === 'refreshTitle')?.value).toBe('Pull to Refresh');
	for (const [id, field, value] of counts) {
		const fields = inspect(saved, id)!.sections.flatMap(section => section.fields);
		expect(fields.find(item => item.id === field)).toMatchObject({ value, min: value });
		for (const child of doc.objects.get(id)!.children) {
			expect(saved.objects.get(child.id)?.parent?.id).toBe(id);
		}
	}
	for (const [id, expected] of [[table, ['Cell', 'Cell2', 'Cell3']], [grid, ['Item', 'Item2', 'Item3', 'Item4']]] as const) {
		const cells = saved.objects.get(id)!.children.filter(child => child.tag.endsWith('Cell'));
		expect(cells.map(cell => attr(cell.el, 'reuseIdentifier'))).toEqual(expected);
	}
}, 30000);

test.skipIf(!hasIbtool)('ibtool can rewrite a static table and reopen its original rows as reusable prototypes', async () => {
	const table = 'Tbl-01-jkl';
	const source = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	let text = applyEdits(source, changeTableMode(openDocument(source), table, 'static').edits);
	const section = addObject(openDocument(text), table, 'tableViewSection');
	text = applyEdits(text, section.edits);
	const row = addObject(openDocument(text), section.id, 'tableViewCell');
	text = applyEdits(text, row.edits);
	const staticDoc = await roundTrip('storyboard', text);
	expect(staticDoc.objects.get(row.id).parent.id).toBe(section.id);
	const back = applyEdits(staticDoc.text, changeTableMode(staticDoc, table, 'prototypes').edits);
	const prototypes = await roundTrip('storyboard', back);
	expect(attr(prototypes.objects.get(table).el, 'dataMode')).toBe('prototypes');
	expect(prototypes.objects.get(table).children.map(entry => entry.id)).toEqual(['Cel-01-pqr', row.id]);
	expect(attr(prototypes.objects.get(row.id).el, 'reuseIdentifier')).toBe('Cell2');
	expect(prototypes.objects.get('Cl1-01-mno').parent.parent.id).toBe('Cel-01-pqr');
	expect(prototypes.objects.get(table).connections.map(link => link.destination)).toEqual(['Det-a1-vc2', 'Det-a1-vc2']);
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens XIB library controls without storyboard-only prototypes and scenes', async () => {
	let text = newXib();
	const initial = openDocument(text);
	const root = initial.topLevel.find(item => item.tag === 'view')!;
	const ids = new Map<string, string>();
	for (const tag of kindsFor(initial, root.id)) {
		const result = addObject(openDocument(text), root.id, tag);
		text = applyEdits(text, result.edits);
		ids.set(tag, result.id);
	}
	text = assignGestureClass(text, ids.get('gestureRecognizer')!);
	expect(text).not.toContain('<prototypes>');
	expect(text).not.toContain('<cells>');
	const doc = await roundTrip('xib', text);
	for (const [tag, id] of ids) expect(doc.objects.get(id)?.tag, tag).toBe(tag);
	expect(doc.scenes).toEqual([]);
}, 30000);
