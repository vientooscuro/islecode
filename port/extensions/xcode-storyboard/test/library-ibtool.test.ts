import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { brokenConnections, openDocument, segues } from '../lib/model.js';
import { applyEdits, attr } from '../lib/xml.js';
import { addObject, addScene, kindsFor, KINDS, SCENE_KINDS, GESTURE_KINDS } from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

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
	add(scenes.get('tableViewController')!, 'refreshControl');
	add(add(ids.get('tableView')!, 'tableViewCell'), 'label');
	const gridCell = add(ids.get('collectionView')!, 'collectionViewCell');
	const cellLabel = add(gridCell, 'label');
	add(ids.get('visualEffectView')!, 'imageView');
	const navItem = add(ids.get('navigationBar')!, 'navigationItem');
	add(navItem, 'barButtonItem');
	add(navItem, 'barButtonItem');
	add(ids.get('tabBar')!, 'tabBarItem');
	const barButton = add(ids.get('toolbar')!, 'barButtonItem');
	add(barButton, 'menu');
	const buttonMenu = add(ids.get('button')!, 'menu');
	const command = add(add(buttonMenu, 'menu'), 'command');
	expect([...ids.keys()].sort()).toEqual([...KINDS].sort());
	const doc = await roundTrip('storyboard', text);
	expect(doc.initialViewController).toBe(home);
	for (const [tag, id] of [...ids, ...scenes]) expect(doc.objects.get(id)?.tag, tag).toBe(tag);
	expect(doc.objects.get(cellLabel)?.parent.id).toBe(gridCell);
	expect(doc.objects.get(command)?.parent.tag).toBe('menu');
	expect(segues(doc).filter(link => link.connection.kind === 'relationship')).toHaveLength(3);
	expect(segues(doc).filter(link => link.connection.segueKind === 'embed')).toHaveLength(1);
	const gestures = [...doc.connections.values()].filter(link => link.property === 'gestureRecognizers');
	expect(gestures).toHaveLength(GESTURE_KINDS.length);
	for (const kind of ['tableViewController', 'collectionViewController']) {
		const controller = doc.objects.get(scenes.get(kind)!);
		const list = controller!.children.find(view => attr(view.el, 'key') === 'view')!;
		expect(list.connections.map(link => link.property).sort()).toEqual(['dataSource', 'delegate']);
	}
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
	expect(text).not.toContain('<prototypes>');
	expect(text).not.toContain('<cells>');
	const doc = await roundTrip('xib', text);
	for (const [tag, id] of ids) expect(doc.objects.get(id)?.tag, tag).toBe(tag);
	expect(doc.scenes).toEqual([]);
}, 30000);
