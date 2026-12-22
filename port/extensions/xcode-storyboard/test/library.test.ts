import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brokenConnections, frameOf, openDocument, segues } from '../lib/model.js';
import { applyEdits, attr, child, elements } from '../lib/xml.js';
import { addObject, addScene, deleteObject, duplicate, moveTo, kindsFor, KINDS, SCENE_KINDS, GESTURE_KINDS } from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';

const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const home = 'Hom-e1-vc1';
const view = 'Hvw-01-abc';
const controller = 'Det-a1-vc2';
const table = 'Tbl-01-jkl';
const button = 'Btn-01-xyz';
const add = (text: string, parent: string, kind: string) => {
	const { edits, id } = addObject(openDocument(text), parent, kind, { x: 11, y: 19 });
	const out = applyEdits(text, edits);
	const doc = openDocument(out);
	expect(doc.objects.get(id)?.tag).toBe(kind);
	expect(doc.duplicates).toBeUndefined();
	return { text: out, doc, id, entry: doc.objects.get(id)! };
};

test('the library distinguishes direct containers, leaf controls, launch screens and prototype hosts', () => {
	const doc = openDocument(story);
	expect(KINDS.every(tag => typeof tag === 'string')).toBe(true);
	expect(new Set(KINDS).size).toBe(KINDS.length);
	expect(kindsFor(doc, home).filter(tag => tag !== 'keyCommand')).toEqual(kindsFor(doc, view));
	expect(kindsFor(doc, button)).not.toContain('view');
	expect(kindsFor(doc, table)).toContain('tableViewCell');
	expect(kindsFor(doc, controller)).toContain('refreshControl');
	expect(kindsFor(doc, controller)).not.toContain('label');
	expect(kindsFor(doc, 'Saf-01-vwx')).toEqual([]);
	expect(kindsFor(doc, 'missing')).toEqual([]);
	expect(() => addObject(doc, home, 'tableViewCell')).toThrow();
	expect(() => addObject(doc, button, 'view')).toThrow(/cannot contain/);
	expect(() => addObject(doc, table, 'collectionViewCell')).toThrow();
	expect(() => addObject(doc, home, 'constructor')).toThrow();
	const launch = openDocument(story.replace('<document ', '<document launchScreen="YES" '));
	expect(kindsFor(launch, view)).not.toContain('containerView');
	expect(() => addScene(launch, 'viewController')).toThrow();
	const xib = openDocument(newXib());
	const root = xib.topLevel.find(entry => entry.tag === 'view')!;
	expect(kindsFor(xib, root.id)).not.toContain('containerView');
	expect(() => addObject(xib, root.id, 'containerView')).toThrow();
	expect(() => addScene(xib, 'viewController')).toThrow();
});

test('table and collection templates preserve cell content hosts, unique identifiers and layout objects', () => {
	const first = add(story, controller, 'tableViewCell');
	const second = add(first.text, table, 'tableViewCell');
	expect(attr(first.entry.el, 'reuseIdentifier')).not.toBe('Cell');
	expect(attr(second.entry.el, 'reuseIdentifier')).not.toBe(attr(first.entry.el, 'reuseIdentifier'));
	const label = add(second.text, second.id, 'label');
	expect(label.entry.parent.tag).toBe('tableViewCellContentView');
	expect(attr(label.entry.parent.el, 'tableViewCell')).toBe(second.id);
	const refresh = add(label.text, controller, 'refreshControl');
	expect(refresh.entry.parent.tag).toBe('tableViewController');
	expect(kindsFor(refresh.doc, controller)).not.toContain('refreshControl');
	expect(() => addObject(refresh.doc, controller, 'refreshControl')).toThrow();
	const grid = add(refresh.text, home, 'collectionView');
	expect(grid.entry.children.some(entry => entry.tag === 'collectionViewFlowLayout' && entry.kind === 'object')).toBe(true);
	const cell = add(grid.text, grid.id, 'collectionViewCell');
	const inner = add(cell.text, cell.id, 'label');
	expect(inner.entry.parent.id).toBe(cell.id);
	expect(attr(inner.entry.el.parent.parent, 'key')).toBe('contentView');
	const blur = add(inner.text, home, 'visualEffectView');
	const decoration = add(blur.text, blur.id, 'imageView');
	expect(attr(decoration.entry.parent.el, 'key')).toBe('contentView');
	expect(brokenConnections(decoration.doc)).toEqual([]);
});

test('menus, commands, bar items and gestures go to the collections Interface Builder owns', () => {
	const toolbar = add(story, home, 'toolbar');
	const action = add(toolbar.text, toolbar.id, 'barButtonItem');
	expect(action.entry.el.parent.name).toBe('items');
	const menu = add(action.text, action.id, 'menu');
	const command = add(menu.text, menu.id, 'command');
	expect(command.entry.el.parent.name).toBe('children');
	expect(command.entry.parent.id).toBe(menu.id);
	expect(kindsFor(command.doc, action.id)).not.toContain('menu');
	const buttonMenu = add(command.text, button, 'menu');
	expect(attr(buttonMenu.entry.parent.el, 'showsMenuAsPrimaryAction')).toBe('YES');
	expect(kindsFor(buttonMenu.doc, 'Nbr-01-xyz')).not.toContain('navigationItem');
	const bar = add(buttonMenu.text, home, 'navigationBar');
	const nav = add(bar.text, bar.id, 'navigationItem');
	const right = add(nav.text, nav.id, 'barButtonItem');
	const left = add(right.text, nav.id, 'barButtonItem');
	expect(attr(left.entry.el, 'key')).not.toBe(attr(right.entry.el, 'key'));
	expect(kindsFor(left.doc, nav.id)).not.toContain('barButtonItem');
	const tab = add(left.text, home, 'tabBar');
	const item = add(tab.text, tab.id, 'tabBarItem');
	expect(item.entry.parent.tag).toBe('tabBar');
	const recognizer = add(item.text, 'Ttl-lb-001', 'tapGestureRecognizer');
	expect(recognizer.entry.kind).toBe('object');
	expect(recognizer.entry.el.parent.name).toBe('objects');
	expect(recognizer.doc.objects.get('Ttl-lb-001').connections).toContainEqual(expect.objectContaining({ kind: 'outletCollection', destination: recognizer.id, property: 'gestureRecognizers' }));
	expect(attr(recognizer.doc.objects.get('Ttl-lb-001').el, 'userInteractionEnabled')).toBe('YES');
	expect(brokenConnections(recognizer.doc)).toEqual([]);
	const deleted = applyEdits(recognizer.text, deleteObject(recognizer.doc, recognizer.id));
	expect(deleted).not.toContain(recognizer.id);
	expect(GESTURE_KINDS.every(tag => KINDS.includes(tag))).toBe(true);
});

test('new scenes have noncolliding locations, distinct storyboard IDs and connected navigation, tab or split roots', () => {
	let text = story;
	const initial = openDocument(text).initialViewController;
	const locations = new Set(openDocument(text).scenes.map(scene => JSON.stringify(scene.canvas && [scene.canvas.x, scene.canvas.y])));
	const identifiers = new Set();
	for (const kind of [...SCENE_KINDS, 'viewController']) {
		const before = openDocument(text);
		const { edits, id } = addScene(before, kind);
		text = applyEdits(text, edits);
		const doc = openDocument(text);
		const added = doc.objects.get(id)!;
		expect(added.tag).toBe(kind);
		expect(doc.initialViewController).toBe(initial);
		const identifier = attr(added.el, kind === 'menu' ? 'identifier' : 'storyboardIdentifier');
		expect(identifier).toBeTruthy();
		expect(identifiers.has(identifier)).toBe(false);
		identifiers.add(identifier);
		const relationships = kind === 'navigationController' ? ['rootViewController'] : kind === 'tabBarController' ? ['viewControllers', 'viewControllers'] :
			kind === 'splitViewController' ? ['masterViewController', 'detailViewController'] : [];
		const count = relationships.length;
		expect(doc.scenes.length).toBe(before.scenes.length + count + 1);
		for (const scene of doc.scenes.slice(before.scenes.length)) {
			const position = JSON.stringify([scene.canvas.x, scene.canvas.y]);
			expect(locations.has(position)).toBe(false);
			locations.add(position);
			expect(scene.objects.some(entry => entry.kind === 'placeholder')).toBe(true);
		}
		const links = segues(doc).filter(link => link.from.id === id);
		expect(links).toHaveLength(count);
		expect(links.map(link => link.connection.relationship)).toEqual(relationships);
		for (const link of links) expect(link.to.tag).toBe('viewController');
		if (kind === 'tableViewController' || kind === 'collectionViewController') {
			const root = added.children.find(kid => attr(kid.el, 'key') === 'view');
			expect(root.connections.map(link => link.property).sort()).toEqual(['dataSource', 'delegate']);
			expect(root.connections.every(link => link.destination === id)).toBe(true);
		}
		expect(brokenConnections(doc)).toEqual([]);
		expect(doc.duplicates).toBeUndefined();
	}
	expect(() => addScene(openDocument(text), 'button')).toThrow();
});

test('adding the first scene installs it and embedding a container creates an attached scene of the right size', () => {
	const empty = newStoryboard().replace(/ initialViewController="[^"]+"/, '').replace(/<scenes>[\s\S]+?<\/scenes>/, '<scenes><!-- retain --></scenes>');
	const result = addScene(openDocument(empty), 'viewController');
	const first = applyEdits(empty, result.edits);
	expect(first).toContain('<!-- retain -->');
	expect(openDocument(first).initialViewController).toBe(result.id);
	const container = add(first, result.id, 'containerView');
	const segue = segues(container.doc).find(s => s.from.id === container.id)!;
	expect(segue.connection.segueKind).toBe('embed');
	expect(segue.to.tag).toBe('viewController');
	const root = child(segue.to.el, 'view')!;
	const { width, height } = frameOf(container.entry.el)!;
	expect(frameOf(root)).toMatchObject({ width, height });
	expect(elements(child(container.doc.root, 'scenes')!)).toHaveLength(2);
	expect(brokenConnections(container.doc)).toEqual([]);
});

test('library edits preserve unknown attributes, comments and siblings even when removing the last gesture', () => {
	const source = newXib().replace('<viewLayoutGuide ', '<subviews dataVersion="3"><!-- keep --></subviews>\n            <connections future="metadata"><!-- note --></connections>\n            <viewLayoutGuide ');
	const root = openDocument(source).topLevel.find(entry => entry.tag === 'view')!;
	const added = add(source, root.id, 'tapGestureRecognizer');
	const removed = applyEdits(added.text, deleteObject(added.doc, added.id));
	expect(removed).toContain('connections future="metadata"');
	expect(removed).toContain('<!-- note -->');
	const control = add(removed, root.id, 'stepper');
	expect(control.text).toContain('<subviews dataVersion="3"><!-- keep -->');
	const deleted = applyEdits(control.text, deleteObject(control.doc, control.id));
	expect(deleted).toContain('<subviews dataVersion="3"><!-- keep -->');
	expect(deleted).toContain('key="safeArea"');
});

test('managed roots, prototype cells and content views cannot be moved to an arbitrary subview list', () => {
	const doc = openDocument(story);
	for (const id of [table, 'Cel-01-pqr', 'Ctv-01-stu', 'Nbr-01-xyz']) {
		expect(() => moveTo(doc, id, view)).toThrow();
		expect(() => duplicate(doc, id)).toThrow();
	}
	const nested = add(story, view, 'containerView');
	expect(() => duplicate(nested.doc, nested.id)).toThrow();
	expect(kindsFor(nested.doc, 'Ctv-01-stu')).not.toContain('containerView');
	expect(() => moveTo(nested.doc, nested.id, 'Cel-01-pqr')).toThrow(/same scene/);
	const list = add(nested.text, view, 'tableView');
	const cell = add(list.text, list.id, 'tableViewCell');
	expect(() => moveTo(cell.doc, nested.id, cell.id)).toThrow(/repeated/);
	const inner = add(nested.text, 'Cel-01-pqr', 'view');
	expect(() => addObject(inner.doc, inner.id, 'containerView')).toThrow();
});

test('duplicating nested views remaps their masks and deleting views leaves no orphan mask references', () => {
	const text = story
		.replace('</stackView>', '<variation key="heightClass=compact"><mask key="subviews"><exclude reference="Lb1-01-pqr"/></mask></variation></stackView>')
		.replace('<mask key="constraints"/>', '<mask key="constraints"><exclude reference="Cn1-01-yza"/></mask>');
	const doc = openDocument(text);
	const clone = openDocument(applyEdits(text, duplicate(doc, 'Stk-01-mno')));
	const copy = clone.objects.get(view)!.children.find(item => item.tag === 'stackView' && item.id !== 'Stk-01-mno')!;
	const mask = child(child(copy.el, 'variation')!, 'mask')!;
	expect(attr(child(mask, 'exclude')!, 'reference')).toBe(copy.children[0].id);
	const withoutLabel = applyEdits(text, deleteObject(doc, 'Ttl-lb-001'));
	expect(withoutLabel).not.toContain('Cn1-01-yza');
	const withoutItem = applyEdits(text, deleteObject(doc, 'Lb1-01-pqr'));
	expect(withoutItem).not.toContain('Lb1-01-pqr');
	expect(withoutItem).toContain('Lb2-01-stu');
});
