import { expect, test } from 'bun:test';
import { inspect } from '../lib/inspect.js';
import { openDocument, stringProperty } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, addScene, changeTableMode, deleteObject, kindsFor } from '../lib/structure.js';
import { newStoryboard } from '../lib/templates.js';
import { applyEdits, attr } from '../lib/xml.js';
import { createSession } from '../session.js';

const xib = (content: string, extra = '') => `<document targetRuntime="iOS.CocoaTouch"${extra}><objects>${content}</objects></document>`;
function editor(initial = newStoryboard()) {
	let doc = openDocument(initial);
	const entry = (id: string) => doc.objects.get(id)!;
	const field = (id: string, name: string) => inspect(doc, id)!.sections.flatMap(s => s.fields).find(item => item.id === name);
	const update = (edits: any[]) => { doc = openDocument(applyEdits(doc.text, edits)); };
	function set(id: string, name: string, value: unknown) {
		const edits = setField(doc, entry(id), name, value);
		update(edits);
		return edits;
	}
	function scene(kind: string) {
		const step = addScene(doc, kind);
		update(step.edits);
		return entry(step.id).children.find(item => item.tag === kind.replace('Controller', ''))!.id;
	}
	return { get doc() { return doc; }, field, entry, update, set, scene };
}

test('standalone bars append independent items without touching existing actions or metadata', () => {
	for (const [tag, child] of [['navigationBar', 'navigationItem'], ['toolbar', 'barButtonItem'], ['tabBar', 'tabBarItem']]) {
		const saved = `<${child} id="saved" future="keep"><connections><action selector="copy:" destination="owner" id="act"/></connections></${child}>`;
		const ed = editor(xib(`<${tag} id="bar"><items><!--keep-->${saved}</items></${tag}>`));
		expect(ed.field('bar', 'itemCount')).toMatchObject({ label: 'Items', type: 'int', indexed: true, appendOnly: true, value: 1, min: 1, max: 65 });
		expect(ed.set('bar', 'itemCount', 4)).toHaveLength(1);
		expect(ed.doc.text).toContain('<!--keep-->' + saved);
		expect(ed.doc.duplicates).toBeUndefined();
		const entries = ed.entry('bar').children;
		expect(entries.map(item => item.tag)).toEqual(Array(4).fill(child));
		expect(new Set(entries.map(item => item.id)).size).toBe(4);
		ed.set(entries[2].id, 'title', 'New Item');
		expect(ed.set('bar', 'itemCount', 4)).toHaveLength(0);
		expect(() => ed.set('bar', 'itemCount', 3)).toThrow(/Delete/);
		ed.update(deleteObject(ed.doc, entries[1].id));
		expect(ed.field('bar', 'itemCount')).toMatchObject({ value: 3, min: 3, max: 67 });
		expect(ed.doc.text).toContain('title="New Item"');
	}
});

test('prototype batches skip reuse identifiers stored as attributes and keyed strings', () => {
	const ed = editor();
	for (const [kind, prefix] of [['collectionView', 'Item'], ['tableView', 'Cell']]) {
		const id = ed.scene(kind + 'Controller');
		ed.update(addObject(ed.doc, id, kind + 'Cell').edits);
		const cells = () => ed.entry(id).children.filter(item => item.tag === kind + 'Cell');
		const { el } = cells()[0];
		ed.update([{ start: el.s, end: el.oe, text: ed.doc.text.slice(el.s, el.oe)
			.replace(` reuseIdentifier="${prefix}"`, '') + `<string key="reuseIdentifier">${prefix}3</string>` }]);
		expect(ed.field(id, 'prototypeCount')).toMatchObject({ label: 'Prototypes', value: 2, min: 2 });
		expect(ed.set(id, 'prototypeCount', 5)).toHaveLength(1);
		expect(cells().map(item => stringProperty(item, 'reuseIdentifier'))).toEqual([prefix + '3', prefix + '2', prefix, prefix + '4', prefix + '5']);
		expect(ed.doc.duplicates).toBeUndefined();
		expect(ed.field(id, 'sectionCount')).toBeUndefined();
	}
});

test('Refreshing shares the controller title and attributed runs with the actual control and removes its links', () => {
	const ed = editor();
	const table = ed.scene('tableViewController');
	const owner = ed.entry(table).parent.id;
	expect(ed.field(owner, 'refreshing')).toMatchObject({ value: false });
	expect(ed.field(table, 'refreshing')).toBeUndefined();
	expect(ed.field(owner, 'refreshTitle')).toBeUndefined();
	ed.set(owner, 'refreshing', true);
	const control = ed.entry(owner).children.find(item => item.tag === 'refreshControl').id;
	expect(kindsFor(ed.doc, table)).not.toContain('refreshControl');
	expect(ed.field(owner, 'refreshing')?.value).toBe(true);
	ed.set(owner, 'refreshTitle', 'Pull to load');
	expect(ed.field(control, 'title')?.value).toBe('Pull to load');
	ed.set(owner, 'refreshTitleRun0FontSize', 13);
	expect(ed.field(control, 'titleRun0FontSize')?.value).toBe(13);
	ed.set(control, 'title', 'Reload');
	expect(ed.field(owner, 'refreshTitle')?.value).toBe('Reload');
	const linked = editor(ed.doc.text.replace('</tableViewController>',
		'<connections><outlet property="refresh" destination="' + control + '" id="Lnk-xy-001"/></connections></tableViewController>'));
	linked.set(owner, 'refreshing', false);
	expect(linked.entry(control)).toBeUndefined();
	expect(linked.doc.text).not.toContain('Lnk-xy-001');
	expect(linked.field(owner, 'refreshing')?.value).toBe(false);
	expect(kindsFor(linked.doc, table)).toContain('refreshControl');
	for (const xml of [ed.doc.text.replace('key="refreshControl"', 'key="unknown"'),
		ed.doc.text.replace('<refreshControl ', '<reference ref="a" key="refreshControl"/><refreshControl '),
		ed.doc.text.replace('key="refreshControl"', 'key="refreshControl" ref="a"'),
		ed.doc.text.replace('iOS.CocoaTouch', 'AppleTV')]) {
		const protectedTable = editor(xml);
		expect(protectedTable.field(owner, 'refreshing')).toBeUndefined();
		expect(kindsFor(protectedTable.doc, table)).not.toContain('refreshControl');
	}
});

test('a static table owns its sections and each section owns its rows', () => {
	const ed = editor();
	const table = ed.scene('tableViewController');
	ed.update(changeTableMode(ed.doc, table, 'static').edits);
	expect(ed.field(table, 'prototypeCount')).toBeUndefined();
	expect(ed.field(table, 'rowCount')).toBeUndefined();
	expect(ed.field(table, 'sectionCount')).toMatchObject({ label: 'Sections', value: 1 });
	expect(ed.set(table, 'sectionCount', 3)).toHaveLength(1);
	const sections = ed.entry(table).children.filter(item => item.tag === 'tableViewSection');
	const second = sections[1].id;
	expect(ed.field(second, 'rowCount')).toMatchObject({ label: 'Rows', value: 0 });
	ed.set(second, 'headerTitle', 'Team');
	expect(ed.set(second, 'rowCount', 3)).toHaveLength(1);
	expect(sections.map(item => ed.field(item.id, 'rowCount')?.value)).toEqual([1, 3, 0]);
	for (const cell of ed.entry(second).children) {
		expect(attr(cell.el, 'reuseIdentifier')).toBeUndefined();
		expect(attr(cell.children[0].el, 'tableViewCell')).toBe(cell.id);
	}
	expect(ed.doc.duplicates).toBeUndefined();
	expect(() => ed.set(second, 'rowCount', 2)).toThrow(/Delete/);
	expect(ed.field(second, 'headerTitle')?.value).toBe('Team');
});

test('collection references and ambiguous prototype identifiers block both insertion paths', () => {
	const ed = editor();
	const table = ed.scene('tableViewController');
	for (const source of [
		ed.doc.text.replace('<prototypes>', '<reference key="sections" ref="group"/><prototypes>'),
		ed.doc.text.replace('<prototypes>', '<string key="dataMode">static</string><prototypes>'),
		ed.doc.text.replace('reuseIdentifier="Cell"', '').replace('</tableViewCell>', '<reference key="reuseIdentifier" ref="value"/></tableViewCell>'),
		ed.doc.text.replace('</tableViewCell>', '<string key="reuseIdentifier">Cell2</string></tableViewCell>'),
	]) {
		const malformed = editor(source);
		expect(malformed.field(table, 'prototypeCount')).toBeUndefined();
		expect(kindsFor(malformed.doc, table)).not.toContain('tableViewCell');
	}
	const linked = editor(xib('<tabBar id="bar" items="other"/>'));
	expect(linked.field('bar', 'itemCount')).toBeUndefined();
	expect(inspect(linked.doc, 'bar')!.sections.flatMap(section => section.fields).find(field => field.label === 'Items')).toBeUndefined();
});

test('controller bars, unsupported modes and ambiguous collections are never count targets', () => {
	for (const xml of [
		'<navigationController id="vc"><navigationBar key="navigationBar" id="bar"/></navigationController>',
		'<tabBarController id="vc"><tabBar key="tabBar" id="bar"/></tabBarController>',
		'<navigationController id="vc"><toolbar key="toolbar" id="bar"/></navigationController>',
		'<toolbar id="bar"><items ref="other"/></toolbar>',
		'<toolbar id="bar"><items/><items/></toolbar>',
		'<toolbar id="bar"><items><customObject id="m"/></items></toolbar>',
		'<toolbar id="bar"><items><barButtonItem id="m"/><barButtonItem id="m"/></items></toolbar>',
		'<toolbar id="bar"><items><barButtonItem id="m"/></items><connections><outlet property="delegate" destination="owner" id="m"/></connections></toolbar>',
		'<tabBar id="bar"><constraints><constraint firstAttribute="height" constant="44" id="bar"/></constraints></tabBar>',
		'<toolbar id="bar"><reference key="items" ref="owner"/></toolbar>',
	]) {
		const ed = editor(xib(xml));
		expect(ed.field('bar', 'itemCount')).toBeUndefined();
		expect(() => ed.set('bar', 'itemCount', 3)).toThrow();
		expect(kindsFor(ed.doc, 'bar').filter(kind => ['barButtonItem', 'tabBarItem', 'navigationItem'].includes(kind))).toEqual([]);
	}
	for (const xml of [xib('<toolbar id="bar"/>', ' launchScreen="YES"'), xib('<toolbar id="bar"/>').replace('iOS.CocoaTouch', 'AppleTV'),
		xib('<tableView id="bar"/>'), xib('<collectionView id="bar"/>')]) {
		const ed = editor(xml);
		expect(ed.field('bar', 'itemCount')).toBeUndefined();
		expect(ed.field('bar', 'prototypeCount')).toBeUndefined();
	}
});

test('an item count edit is bounded, atomic and cannot be replayed at an older revision', async () => {
	let xml = xib('<tabBar id="bar"><items><!--keep--></items></tabBar>');
	let revision = 1;
	const errors: string[] = [];
	const session = createSession({
		getText: () => xml, getVersion: () => revision, post() {},
		showError: message => errors.push(message),
		applyEdits: async edits => {
			xml = applyEdits(xml, edits);
			revision++;
			session.documentChanged();
			return true;
		},
	});
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'select', id: 'bar' });
	const set = (value: unknown, version = revision) => session.onMessage({ type: 'setField', id: 'bar', field: 'itemCount', value, revision: version });
	for (const bad of [65, 1.5, '2', false]) await set(bad);
	expect(revision).toBe(1);
	await set(64);
	expect(revision).toBe(2);
	expect(xml).toContain('<!--keep-->');
	expect(session.doc.duplicates).toBeUndefined();
	expect(session.doc.objects.get('bar').children).toHaveLength(64);
	expect(editor(xml).field('bar', 'itemCount')).toMatchObject({ min: 64, max: 128, value: 64, indexed: true });
	await set(65, 1);
	expect(errors.at(-1)).toMatch(/changed/i);
	expect(revision).toBe(2);
});
