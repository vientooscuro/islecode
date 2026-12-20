import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSession } from '../session.js';
import { applyEdits } from '../lib/xml.js';

const fixture = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');

function setup(initial = fixture) {
	let text = initial;
	let version = 1;
	const posted: any[] = [];
	const errors: string[] = [];
	let reveals: number[][] = [];
	let rejectEdits = false;
	const session = createSession({
		getText: () => text,
		getVersion: () => version,
		post: (message: unknown) => void posted.push(JSON.parse(JSON.stringify(message))),
		applyEdits: async (edits: any[], expected: number) => {
			if (expected !== version || rejectEdits) return false;
			text = applyEdits(text, edits);
			version++;
			session.documentChanged();
			return true;
		},
		showError: (message: string) => void errors.push(message),
		openText: () => {},
		reveal: (a: number, b: number) => void reveals.push([a, b]),
	});
	return { session, posted, errors, reveals, text: () => text, setText: (next: string) => { text = next; version++; session.documentChanged(); }, reject: () => (rejectEdits = true) };
}

test('the initial scene can be reassigned and cleared without removing another selection', async () => {
	const { session, posted, text, errors } = setup();
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'setInitial', id: 'Hom-e1-vc1' });
	expect(text()).toContain('initialViewController="Hom-e1-vc1"');
	await session.onMessage({ type: 'setInitial', id: 'Nv1-aB-c2d', initial: false });
	expect(text()).toContain('initialViewController="Hom-e1-vc1"');
	await session.onMessage({ type: 'setInitial', id: 'Hom-e1-vc1', initial: false });
	expect(text()).not.toContain('initialViewController=');
	await session.onMessage({ type: 'select', id: 'Hom-e1-vc1' });
	expect(posted.at(-1).data.initial).toBe(false);
	expect(errors).toEqual([]);
});

test('ready sends the header, then the scenes in chunks', async () => {
	const { session, posted } = setup();
	await session.onMessage({ type: 'ready' });
	expect(posted.map(m => m.type)).toEqual(['init', 'scenes', 'inspect']);
	expect(posted[0]).toMatchObject({ kind: 'storyboard', platform: 'ios', supported: true, count: 3, initial: 'Nv1-aB-c2d' });
	expect(posted[0].colors.labelColor).toBeDefined();
	expect(posted[1].scenes.map((s: any) => s.title)).toEqual(['Navigation Controller Scene', 'Home Scene', 'Detail Scene']);
	expect(posted[2]).toEqual({ type: 'inspect', id: undefined, data: null });
});

test('selecting sends the inspector data of the object', async () => {
	const { session, posted } = setup();
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'select', id: 'Ttl-lb-001' });
	const inspect = posted.at(-1);
	expect(inspect.id).toBe('Ttl-lb-001');
	expect(inspect.data.name).toBe('Label - Hello, Storyboard');
});

test('an edit goes through applyEdits, and only the changed scene is sent again', async () => {
	const { session, posted, text } = setup();
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'select', id: 'Ttl-lb-001' });
	posted.length = 0;
	await session.onMessage({ type: 'setField', id: 'Ttl-lb-001', field: 'text', value: 'Changed' });
	expect(text()).toContain('text="Changed"');
	const patch = posted.find(m => m.type === 'patch');
	expect(patch.scenes.map((s: any) => s.id)).toEqual(['Hsc-02-def']);
	expect(patch.remove).toEqual([]);
	expect(patch.order).toBeUndefined();
	expect(posted.at(-1).data.sections[0].fields[0].value).toBe('Changed');
});

test('another writer: a removed scene and a new order are patched', async () => {
	const { session, posted, setText } = setup();
	await session.onMessage({ type: 'ready' });
	posted.length = 0;
	const start = fixture.indexOf('        <!--Detail-->');
	const end = fixture.indexOf('    </scenes>');
	setText(fixture.slice(0, start) + fixture.slice(end));
	const patch = posted.find(m => m.type === 'patch');
	expect(patch.remove).toEqual(['Dsc-03-ghi']);
	expect(patch.order).toEqual(['Nsc-01-abc', 'Hsc-02-def']);
});

test('a document that does not parse shows its error and is never written', async () => {
	const { session, posted, errors, text } = setup('<document><scenes></document>');
	await session.onMessage({ type: 'ready' });
	expect(posted[0].type).toBe('error');
	expect(posted[0].message).toMatch(/line 1/);
	await session.onMessage({ type: 'setField', id: 'a-b-c', field: 'text', value: 'x' });
	expect(errors[0]).toMatch(/left as it is/);
	expect(text()).toBe('<document><scenes></document>');
});

test('a bad message, a gone object and a rejected edit report an error and write nothing', async () => {
	const { session, errors, text, reject } = setup();
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'evil' });
	await session.onMessage({ type: 'setField', id: 'Zzz-zz-zzz', field: 'text', value: 'x' });
	await session.onMessage({ type: 'setField', id: 'Ttl-lb-001', field: 'alpha', value: 5 });
	expect(errors).toEqual(['Ignored a message the Storyboard editor does not understand.', 'The object is gone.', 'Alpha is not a valid number.']);
	reject();
	await session.onMessage({ type: 'setField', id: 'Ttl-lb-001', field: 'text', value: 'x' });
	expect(errors.at(-1)).toMatch(/changed while it was edited/);
	expect(text()).toBe(fixture);
});

test('a refused edit refreshes the selected field even when the document version did not change', async () => {
	const { session, posted, reject, text } = setup();
	const id = 'Ttl-lb-001';
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'select', id });
	const original = posted.at(-1).data;
	await session.onMessage({ type: 'setField', id, field: 'alpha', value: 5 });
	expect(posted.at(-1)).toEqual({ type: 'inspect', id, data: original, reset: 'alpha' });
	reject();
	await session.onMessage({ type: 'setField', id, field: 'text', value: 'Invalid' });
	expect(posted.at(-1)).toEqual({ type: 'inspect', id, data: original, reset: 'text' });
	expect(text()).toBe(fixture);
});

test('reveal passes the element range to the host', async () => {
	const { session, reveals } = setup();
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'reveal', id: 'Ttl-lb-001' });
	expect(fixture.slice(reveals[0][0], reveals[0][0] + 6)).toBe('<label');
});

test('a xib has one synthetic scene of its top-level objects', async () => {
	const xib = readFileSync(join(import.meta.dir, 'fixtures/Cell.xib'), 'utf8');
	const { session, posted } = setup(xib);
	await session.onMessage({ type: 'ready' });
	expect(posted[1].scenes[0]).toMatchObject({ id: 'xib', title: 'Objects', xib: true });
});

test('render posts each scene, and Update Frames writes the simulator frames of that scene only', async () => {
	const posted: any[] = [];
	let text = fixture;
	let version = 1;
	let rendersRun = 0;
	const png = Buffer.from('png');
	const session = createSession({
		getText: () => text, getVersion: () => version, post: (m: any) => void posted.push(m),
		applyEdits: async (edits: any[]) => { text = applyEdits(text, edits); version++; session.documentChanged(); return true; },
		showError: (m: string) => { throw new Error(m); }, showInfo: () => {}, openText: () => {}, reveal: () => {},
		render: async () => {
			rendersRun++;
			return { scenes: {
				'Hsc-02-def': { png, size: [393, 852], frames: { 'Ttl-lb-001': { f: [16, 75, 361, 28], a: [16, 75, 361, 28] }, 'Hvw-01-abc': { f: [0, 0, 393, 852], a: [0, 0, 393, 852] } } },
				'Nsc-01-abc': { png, size: [393, 852], frames: { 'Ttl-lb-001': { f: [1, 1, 1, 1], a: [1, 1, 1, 1] } } },
			} };
		},
	} as any);
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'render', dark: true });
	const rendered = posted.filter(m => m.type === 'rendered');
	expect(rendered.map(m => m.scene)).toEqual(['Hsc-02-def', 'Nsc-01-abc']);
	expect(rendered[0].png).toBe('data:image/png;base64,cG5n');
	expect(rendered[0].frames['Ttl-lb-001']).toEqual({ a: [16, 75, 361, 28] });
	await session.onMessage({ type: 'updateFrames' });
	expect(rendersRun).toBe(1);
	expect(text).toContain('<rect key="frame" x="16" y="75" width="361" height="28"/>');
	expect(text).not.toContain('x="1" y="1"');
});

test('connect writes the class line and the document element together, and refuses without a class or a found class', async () => {
	const swift = 'final class HomeViewController: UIViewController {\n    @IBOutlet weak var titleLabel: UILabel!\n}\n';
	const calls: any[] = [];
	let text = fixture;
	let version = 1;
	let found: any = { files: [{ path: '/w/HomeViewController.swift', text: swift }] };
	const errors: string[] = [];
	const session = createSession({
		getText: () => text, getVersion: () => version, post: () => {}, applyEdits: async () => true, showError: (m: string) => void errors.push(m), openText: () => {}, reveal: () => {},
		classSource: async () => found,
		applyAll: async (docEdits: any[], code: any[]) => { calls.push({ docEdits, code }); text = applyEdits(text, docEdits); version++; return true; },
	} as any);
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'connect', kind: 'outlet', source: 'Lb2-01-stu', controller: 'Hom-e1-vc1', name: 'second' });
	expect(calls[0].code).toEqual([{ path: '/w/HomeViewController.swift', start: swift.indexOf('UILabel!') + 8, end: swift.indexOf('UILabel!') + 8, text: '\n    @IBOutlet weak var second: UILabel!' }]);
	expect(text).toContain('<outlet property="second" destination="Lb2-01-stu"');
	await session.onMessage({ type: 'connect', kind: 'action', source: 'Btn-01-xyz', controller: 'Hom-e1-vc1', name: 'save' });
	expect(calls[1].code[0].text).toContain('@IBAction func save(_ sender: Any) {');
	found = { files: [] };
	await session.onMessage({ type: 'connect', kind: 'outlet', source: 'Lb2-01-stu', controller: 'Hom-e1-vc1', name: 'third' });
	await session.onMessage({ type: 'connect', kind: 'outlet', source: 'Lb2-01-stu', controller: 'Det-a1-vc2', name: 'third' });
	expect(errors).toEqual(['The class HomeViewController was not found in the Swift or Objective-C files of the workspace.', 'Set the Class of the view controller in the Identity inspector first.']);
});

test('launch screens identify disallowed classes and the owner of each connection', async () => {
	const { session, posted } = setup(fixture.replace('<document ', '<document launchScreen="YES" '));
	await session.onMessage({ type: 'ready' });
	expect(posted[0].launchScreen).toBe(true);
	expect(posted[0].limitations).toContainEqual({ id: 'Hom-e1-vc1', message: 'A launch screen cannot use a custom class.' });
	expect(posted[0].limitations.some((issue: any) => issue.message.includes('outlet') && issue.id === 'Hom-e1-vc1')).toBe(true);
});

test('the size class of the canvas changes rendering without changing the document', async () => {
	const { session, posted, errors, text } = setup();
	await session.onMessage({ type: 'ready' });
	const id = 'Ttl-lb-001', key = 'widthClass=regular', field = 'hidden';
	await session.onMessage({ type: 'setVariation', id, key, field, value: true });
	expect(text()).toContain('widthClass=regular');
	const snapshot = text();
	posted.length = 0;
	await session.onMessage({ type: 'traits', widthClass: 'regular', heightClass: 'regular' });
	expect(text()).toBe(snapshot);
	const root = posted.find(message => message.type === 'patch').scenes.find((scene: any) => scene.id === 'Hsc-02-def').objects[0].children[0];
	expect(root.children.find((view: any) => view.id === id).draw.hidden).toBe(true);
	await session.onMessage({ type: 'removeVariation', id, key, field });
	expect(text()).not.toContain('widthClass=regular');
	expect(errors).toEqual([]);
});

test('image completion keeps assets separate from system symbols and requests alternate bar item images', async () => {
	const source = '<document type="com.apple.InterfaceBuilder3.CocoaTouch.XIB"><objects><tabBarItem id="item" landscapeImage="Photo"><imageReference key="largeContentSizeImage" image="star" catalog="system"/></tabBarItem></objects><resources><image name="star" catalog="system"/><image name="Photo" catalog="system"/><image name="Photo"/></resources></document>';
	const sent: any[] = [], requests: any[] = [];
	const session = createSession({
		getText: () => source, getVersion: () => 1, post: (message: any) => sent.push(message),
		loadAssets: async (names: any) => { requests.push(names); return { images: [], colors: [] }; },
	});
	await session.onMessage({ type: 'ready' });
	expect(sent[0].resources.images).toEqual(['Photo']);
	expect(requests).toEqual([{ images: ['Photo'], colors: [], symbols: ['star'], scale: 2 }]);
});

test('resolves only document asset names, rejects stale replies and reuses unchanged images', async () => {
	const requests: any[] = [], responses: any[] = [], sent: any[] = [];
	let version = 1;
	let text = '<document type="com.apple.InterfaceBuilder3.CocoaTouch.XIB"><objects><imageView id="im" image="Harbor"><color key="backgroundColor" name="Foam"/></imageView><button id="bn"><state key="normal"><imageReference key="image" image="star" catalog="system"/></state></button></objects></document>';
	const session = createSession({
		getText: () => text, getVersion: () => version, post: (message: any) => sent.push(message),
		loadAssets: (names: any) => { requests.push(names); return new Promise(done => responses.push(done)); },
	});
	await session.onMessage({ type: 'ready' });
	expect(requests).toEqual([{ images: ['Harbor'], colors: ['Foam'], symbols: ['star'], scale: 2 }]);
	text = text.replace('Harbor', 'Cliff');
	version++;
	session.documentChanged();
	text = text.replace('id="im"', 'id="im" alpha="0.5"');
	version++;
	session.documentChanged();
	expect(requests.length).toBe(2);
	responses[1]({ images: [{ name: 'Cliff' }], colors: [] });
	responses[0]({ images: [{ name: 'Harbor' }], colors: [] });
	await Promise.resolve();
	expect(sent.filter(m => m.type === 'assets')).toEqual([{ type: 'assets', images: [{ name: 'Cliff' }], colors: [] }]);
});

test('the palette adds a sibling, a gesture to the actual view, and an independent connected scene', async () => {
	const { session, posted, errors, reject } = setup();
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'select', id: 'Ttl-lb-001' });
	const items = posted.at(-1).data.library;
	const view = items.find((i: any) => i.kind === 'switch');
	const tap = items.find((i: any) => i.kind === 'tapGestureRecognizer');
	expect(view.parent).toBe(session.doc.objects.get('Ttl-lb-001').parent.id);
	expect(tap.parent).toBe('Ttl-lb-001');
	expect(items.some((i: any) => i.kind === 'tableViewCell')).toBe(false);
	await session.onMessage({ type: 'addObject', kind: view.kind, parent: view.parent, x: 92, y: 114 });
	expect(session.doc.objects.get(posted.at(-1).id).tag).toBe('switch');
	await session.onMessage({ type: 'addObject', kind: tap.kind, parent: tap.parent });
	expect(session.doc.objects.get(posted.at(-1).id).tag).toBe('tapGestureRecognizer');
	await session.onMessage({ type: 'addScene', kind: 'navigationController' });
	expect(errors).toEqual([]);
	expect(session.doc.scenes.length).toBe(5);
	expect(session.doc.objects.get(posted.at(-1).id).tag).toBe('navigationController');
	reject();
	const before = posted.length;
	await session.onMessage({ type: 'addScene', kind: 'viewController' });
	expect(posted.length).toBe(before);
	expect(errors[0]).toContain('changed');
});

// Follow the page protocol: select the new ID on focus, then send the revision of the visible field.
async function paletteSession(initial = fixture) {
	const { session, posted, errors, text } = setup(initial);
	const send = async (message: object) => {
		await session.onMessage(message);
		expect(errors).toEqual([]);
	};
	await send({ type: 'ready' });
	const current = () => posted.at(-1).data;
	const select = async (id: string) => {
		await send({ type: 'select', id });
		expect(current()?.id).toBe(id);
		return current();
	};
	const add = async (kind: string, position?: { x: number; y: number }) => {
		const row = [...(current()?.library ?? []), ...posted[0].sceneTypes].find(item => item.kind === kind);
		expect(row, kind).toBeDefined();
		await send(row.group === 'Scenes' ? { type: 'addScene', kind } : { type: 'addObject', kind, parent: row.parent, ...position });
		expect(posted.at(-1).type).toBe('focus');
		return (await select(posted.at(-1).id)).id as string;
	};
	const field = (key: string) => current().sections.flatMap(s => s.fields).find(f => f.id === key);
	const edit = async (key: string, value: unknown) => {
		const { id, revision } = current();
		const before = posted.length;
		await send({ type: 'setField', id, revision, field: field(key).id, value });
		return posted.slice(before).find(m => m.type === 'patch')?.scenes[0];
	};
	return { session, send, select, add, edit, field, text };
}

test('collection sizing edits update the canvas even when the original frame stays unchanged', async () => {
	const { session, select, add, edit, field, text } = await paletteSession();
	const controller = await add('collectionViewController');
	const grid = session.doc.objects.get(controller).children.find(item => item.tag === 'collectionView');
	const flow = grid.children.find(item => item.tag === 'collectionViewFlowLayout');
	const cell = await add('collectionViewCell');
	await edit('customSizeMode', 'custom');
	const patch = await edit('customSizeWidth', 127);
	const collection = scene => scene?.objects.find(item => item.id === controller)?.children.find(item => item.id === grid.id);
	const row = scene => collection(scene)?.children.find(item => item.id === cell);
	expect(row(patch)?.draw).toMatchObject({ customSize: [127, 80], automatic: false });
	expect(row(patch).frame.slice(2)).toEqual([80, 80]);
	await select(grid.id);
	const automatic = collection(await edit('estimatedItemSizeMode', 'automatic'))?.draw.flow;
	expect(automatic?.automatic).toBe(true);
	expect(automatic?.estimated).toBeUndefined();
	await select(flow.id);
	expect(field('estimatedItemSizeMode').value).toBe('automatic');
	const estimated = collection(await edit('estimatedItemSizeHeight', 63))?.draw.flow;
	expect(estimated?.estimated).toEqual([80, 63]);
	expect(estimated?.automatic).toBeFalsy();
	await select(cell);
	const modern = row(await edit('customSizeMode', 'automatic'));
	expect(modern.draw.automatic).toBe(true);
	expect(modern.draw.customSize).toBeUndefined();
	const reopened = await paletteSession(text());
	await reopened.select(grid.id);
	expect(reopened.field('estimatedItemSizeHeight').value).toBe(63);
	await reopened.select(cell);
	expect(reopened.field('customSizeMode').value).toBe('automatic');
});

test('a collection cell uses the actual content view for drag coordinates after changing size mode', async () => {
	const { session, send, select, add, edit } = await paletteSession();
	await add('collectionViewController');
	const cell = await add('collectionViewCell');
	const labelRow = async () => (await select(cell)).library.find(item => item.kind === 'label');
	expect(await labelRow()).toMatchObject({ parent: cell, container: cell });
	await edit('customSizeMode', 'automatic');
	const content = session.doc.objects.get(cell).children.find(child => child.tag === 'collectionViewCellContentView');
	await send({ type: 'setFrame', id: content.id, x: 8, y: 12, width: 60, height: 52 });
	expect(await labelRow()).toMatchObject({ parent: cell, container: content.id });
	const label = await add('label', { x: 3, y: 6 });
	expect(session.doc.objects.get(label).parent.id).toBe(content.id);
	expect((await select(label)).size.frame).toMatchObject({ x: 3, y: 6 });
	await select(cell);
	await edit('customSizeMode', 'default');
	expect(await labelRow()).toMatchObject({ parent: cell, container: cell });
	expect(session.doc.objects.get(label).parent.id).toBe(cell);
});

test('Look Around keeps its filter while editing its menu, alternate and controller shortcut', async () => {
	const { select, add, edit, field, text } = await paletteSession();
	const look = await add('lookAroundViewController');
	await edit('pointOfInterestFilter', 'inclusion');
	await edit('addCategory', 'museum');
	const patch = await edit('categoryMuseum', 'evCharger');
	expect(patch.objects.find(item => item.id === look).draw.map.categories).toEqual(['evCharger']);
	expect(field('categoryMuseum')).toBeUndefined();
	await add('navigationItem');
	await add('barButtonItem');
	await add('menu');
	const command = await add('command');
	const property = '📍 North & West\nMuseum';
	await edit('propertyListString', property);
	const alternate = await add('commandAlternate');
	await edit('actionName', 'showRoute:');
	await edit('modifierShift', true);
	await select(look);
	const shortcut = await add('keyCommand');
	await edit('modifierShift', false);
	await select(command);
	await edit('localizationMode', 'never');
	const reopened = await paletteSession(text());
	await reopened.select(look);
	expect(reopened.field('categoryEvCharger').value).toBe('evCharger');
	await reopened.select(shortcut);
	expect(reopened.field('modifierShift').value).toBe(false);
	await reopened.select(alternate);
	expect(reopened.field('modifierShift').value).toBe(true);
	expect(reopened.field('actionName').value).toBe('showRoute:');
	await reopened.select(command);
	expect(reopened.field('propertyListString').value).toBe(property);
	expect(reopened.field('localizationMode').value).toBe('never');
});

test('reselecting an edge pan preserves its masks and action, deleting it keeps the other gesture', async () => {
	const { select, add, edit, send, text } = await paletteSession();
	const label = 'Ttl-lb-001';
	await select(label);
	const tap = await add('tapGestureRecognizer');
	await edit('primaryButton', false);
	await select(label);
	const edge = await add('screenEdgePanGestureRecognizer');
	await edit('edgeRight', true);
	await edit('continuousScroll', true);
	await send({ type: 'connect', kind: 'action', source: edge, controller: 'Hom-e1-vc1', name: 'handleEdge:', existing: true });
	await select(tap);
	await select(edge);
	await edit('discreteScroll', true);
	const reopened = await paletteSession(text());
	const { connections } = await reopened.select(edge);
	expect(connections.outgoing).toMatchObject([{ selector: 'handleEdge:', destination: 'Hom-e1-vc1' }]);
	for (const id of ['edgeRight', 'continuousScroll', 'discreteScroll']) expect(reopened.field(id).value).toBe(true);
	await reopened.send({ type: 'deleteObject', id: edge });
	expect((await reopened.select(label)).connections.outgoing).toMatchObject([{ property: 'gestureRecognizers', destination: tap }]);
	await reopened.select(tap);
	expect(reopened.field('secondaryButton').value).toBe(true);
	expect(reopened.text()).not.toContain(edge);
});

test('a late simulator answer cannot overwrite newer frames or the active device', async () => {
	let version = 1;
	const posted: string[] = [], responses: any[] = [], requests: any[] = [], errors: string[] = [];
	const session = createSession({
		getText: () => fixture, getVersion: () => version, post: (m: any) => posted.push(m.type),
		applyEdits: async () => { posted.push('write'); return true; },
		showError: (m: string) => errors.push(m),
		render: (request: any) => { requests.push(request); return new Promise(resolve => responses.push(resolve)); },
	});
	const done = () => responses.shift()({ scenes: { 'Hsc-02-def': { png: Buffer.from('png'), size: [393, 852], frames: { 'Ttl-lb-001': { f: [1, 2, 3, 4], a: [1, 2, 3, 4] } } } } });
	await session.onMessage({ type: 'ready' });
	const updating = session.onMessage({ type: 'updateFrames', device: 'retina6_12', landscape: false });
	version++;
	session.documentChanged();
	done();
	await updating;
	expect(posted).not.toContain('write');
	expect(posted).not.toContain('rendered');
	expect(requests[0].orientation).toBe('portrait');
	const rendering = session.onMessage({ type: 'render', landscape: true });
	done();
	await rendering;
	const rotate = session.onMessage({ type: 'updateFrames', landscape: false });
	expect(requests).toHaveLength(3);
	session.dispose();
	done();
	await rotate;
	expect(posted).not.toContain('write');
	expect(errors).toEqual([]);
});

test('the inspector changes a table in one edit and offers sections or reusable cells for its current mode', async () => {
	const { session, posted, errors, text } = setup();
	const id = 'Tbl-01-jkl';
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'select', id });
	const current = () => posted.findLast(m => m.type === 'inspect').data;
	expect(current().table).toEqual({ current: 'prototypes', modes: ['prototypes', 'static'] });
	await session.onMessage({ type: 'changeTableMode', id, mode: 'static' });
	expect(text()).toContain('dataMode="static"');
	expect(current().table.current).toBe('static');
	expect(current().library.some((item: any) => item.kind === 'tableViewSection')).toBe(true);
	expect(posted.at(-1)).toEqual({ type: 'focus', id });
	const saved = text();
	await session.onMessage({ type: 'changeTableMode', id, mode: 'unknown' });
	expect(text()).toBe(saved);
	await session.onMessage({ type: 'changeTableMode', id, mode: 'prototypes' });
	expect(current().library.some((item: any) => item.kind === 'tableViewCell')).toBe(true);
	expect(text()).toContain('dataMode="prototypes"');
	expect(errors).toEqual(['Ignored a message the Storyboard editor does not understand.']);
});

test('custom properties respect selection, cache classes and reject a stale runtime edit', async () => {
	let text = fixture;
	let version = 1;
	const posted: any[] = [];
	const errors: string[] = [];
	const requests: any[] = [];
	const session = createSession({
		getText: () => text, getVersion: () => version, post: (message: any) => posted.push(message),
		inspectables: (name: string, signal: AbortSignal) => new Promise(done => requests.push({ name, signal, done })),
		applyEdits: async (edits: any[]) => { text = applyEdits(text, edits); version++; session.documentChanged(); return true; },
		showError: (error: string) => errors.push(error),
	});
	const id = 'Hom-e1-vc1';
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'select', id });
	expect(requests[0].name).toBe('HomeViewController');
	await session.onMessage({ type: 'select', id: 'Ttl-lb-001' });
	expect(requests[0].signal.aborted).toBe(true);
	const fields = [{ name: 'cornerRadius', type: 'number' }];
	requests[0].done(fields);
	await Promise.resolve();
	expect(posted.at(-1).data.inspectables).toBeUndefined();
	await session.onMessage({ type: 'select', id });
	requests[1].done(fields);
	await Promise.resolve();
	expect(posted.at(-1).data.inspectables).toEqual(fields);
	const spec = { keyPath: 'cornerRadius', type: 'number', value: 7.5 };
	await session.onMessage({ type: 'addRuntime', id, spec, revision: 1 });
	expect(posted.at(-1).data.runtime).toEqual([{ index: 0, ...spec }]);
	await session.onMessage({ type: 'removeRuntime', id, index: 0, revision: 1 });
	expect(errors).toHaveLength(1);
	expect(text).toContain('value="7.5"');
	expect(requests).toHaveLength(2);
	session.refreshClasses();
	expect(requests).toHaveLength(3);
	session.dispose();
	expect(requests.at(-1).signal.aborted).toBe(true);
});

test('selecting an incoming connection edits the sender and keeps the inspected destination selected', async () => {
	const { session, posted, text, errors } = setup();
	await session.onMessage({ type: 'ready' });
	const select = { type: 'select', id: 'Hom-e1-vc1', connection: 'Act-01-ghi' };
	await session.onMessage(select);
	expect(posted.at(-1).data.connections.selected).toBe('Act-01-ghi');
	expect(posted.at(-1).data.connections.fields.find((f: any) => f.id === 'eventType').value).toBe('touchUpInside');
	await session.onMessage({ type: 'setConnection', id: 'Act-01-ghi', field: 'eventType', value: 'touchDown', revision: 1 });
	expect(text()).toContain('eventType="touchDown"');
	expect(posted.at(-1).id).toBe(select.id);
	await session.onMessage({ ...select, connection: 'Ds1-01-vwx' });
	expect(posted.at(-1).data.connections.selected).toBeUndefined();
	expect(errors).toEqual([]);
});

test('a XIB owner accepts an existing selector with no source edit or duplicate connection', async () => {
	const xib = readFileSync(join(import.meta.dir, 'fixtures/Cell.xib'), 'utf8');
	const { session, text, posted, errors } = setup(xib);
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'select', id: '-1' });
	expect(posted.at(-1).data.identity.map((field: any) => field.id)).toContain('customClass');
	await session.onMessage({ type: 'setField', id: '-1', field: 'customClass', value: 'Editor' });
	expect(text()).toContain('customClass="Editor"');
	const view = session.doc.topLevel.find((item: any) => item.kind === 'view');
	await session.onMessage({ type: 'addObject', kind: 'button', parent: view.id });
	const source = posted.at(-1).id;
	await session.onMessage({ type: 'select', id: source });
	expect(posted.at(-1).data.connections).toMatchObject({ owner: '-1', action: true });
	const link = { type: 'connect', controller: '-1', source, kind: 'action', name: 'apply:forEvent:', existing: true };
	await session.onMessage(link);
	expect(text()).toContain('selector="apply:forEvent:" destination="-1" eventType="touchUpInside"');
	const original = text();
	await session.onMessage(link);
	expect(text()).toBe(original);
	expect(errors).toEqual(['This action is already connected.']);
});

test('a late segment title cannot update a different segment that inherited its index', async () => {
	const initial = '<document targetRuntime="iOS.CocoaTouch"><objects><segmentedControl id="tabs"><segments><segment title="A"/><segment title="B"/><segment title="C"/></segments></segmentedControl></objects></document>';
	const { session, posted, errors, text, setText } = setup(initial);
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'select', id: 'tabs' });
	const revision = posted.at(-1).data.revision;
	const shorter = initial.replace('<segment title="A"/>', '');
	setText(shorter);
	await session.onMessage({ type: 'setField', id: 'tabs', field: 'segment1Title', value: 'Edited B', revision });
	expect(text()).toBe(shorter);
	expect(errors[0]).toMatch(/changed/);
	await session.onMessage({ type: 'setField', id: 'tabs', field: 'segment1Title', value: 'Edited C', revision: revision + 1 });
	expect(text()).toContain('<segment title="Edited C"/>');
});

test('the Size inspector loads one equation on demand and applies its edits against that revision', async () => {
	const id = 'Cn1-01-yza';
	const initial = fixture.replace('<mask key="constraints"/>', '<mask key="constraints"><exclude reference="Cn1-01-yza"/></mask>');
	const { session, posted, errors, text } = setup(initial);
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'select', id: 'Ttl-lb-001' });
	const references = () => posted.at(-1).data.size.referencing;
	expect(references().every((c: any) => !c.fields)).toBe(true);
	await session.onMessage({ type: 'select', id: 'Ttl-lb-001', constraint: id });
	const selected = () => references().find((c: any) => c.id === id);
	expect(references().filter((c: any) => c.fields)).toHaveLength(1);
	expect(selected().installed).toBe(false);
	expect(selected().fields.find((f: any) => f.id === 'firstItem').value).toBe('Ttl-lb-001');
	await session.onMessage({ type: 'setVariation', revision: 1, key: 'default', field: 'installed', id, value: true });
	expect(selected().installed).toBe(true);
	expect(text()).not.toContain('exclude reference="Cn1-01-yza"');
	await session.onMessage({ type: 'setConstraint', revision: 2, id, field: 'swapItems', value: true });
	expect(selected().fields.find((f: any) => f.id === 'firstItem').value).toBe('Saf-01-vwx');
	expect(selected().constant).toBe(-16);
	await session.onMessage({ type: 'setConstraint', revision: 2, id, field: 'constant', value: 32 });
	expect(errors[0]).toMatch(/changed/);
	expect(selected().constant).toBe(-16);
});

test('fresh constraints reveal their equation without moving the selection or replaying stale requests', async () => {
	const { session, posted, errors, text } = setup();
	const view = 'Btn-01-xyz';
	const message = { type: 'addConstraint', revision: 1, spec: { kind: 'size', view, attribute: 'width', constant: 96 } };
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'select', id: view });
	await session.onMessage(message);
	const focus = posted.at(-1);
	expect(focus).toMatchObject({ type: 'focus', constraint: true });
	expect(text()).toContain(`id="${focus.id}"`);
	await session.onMessage({ type: 'select', id: view, constraint: focus.id });
	const selected = posted.at(-1).data;
	expect(selected.id).toBe(view);
	expect(selected.size.constraints.find((c: any) => c.id === focus.id)?.fields.length).toBeGreaterThan(0);
	const current = text();
	await session.onMessage(message);
	expect(errors[0]).toMatch(/changed/);
	expect(text()).toBe(current);
});

test('the bar inspector loads one state, keeps it over edits and leaves it on selection change', async () => {
	const { session, posted, text, errors } = setup();
	const id = 'Nbr-01-xyz';
	const select = { type: 'select', id };
	const bar = { mode: 'Compact Scroll Edge', part: 'Back', state: 'Highlighted' };
	await session.onMessage({ type: 'ready' });
	await session.onMessage(select);
	expect(posted.at(-1).data.bar.mode).toBe('Standard');
	await session.onMessage({ ...select, bar });
	const field = 'compactScrollEdgeAppearanceBackHighlightedTitleOffsetY';
	expect(posted.at(-1).data.sections.filter(s => s.bar).map(s => s.bar)).toEqual([{ mode: bar.mode }, bar]);
	await session.onMessage({ type: 'setField', id, field, value: -2 });
	expect(errors).toEqual([]);
	expect(text()).toContain('compactScrollEdgeAppearance');
	expect(posted.at(-1).data.bar).toMatchObject(bar);
	await session.onMessage({ type: 'select', id: 'Hom-e1-vc1' });
	await session.onMessage(select);
	expect(posted.at(-1).data.bar).toMatchObject({ mode: 'Standard', part: 'Button', state: 'Normal' });
});

test('two weights of one SF Symbol have separate masks while invalid names cannot address weight variants', async () => {
	const requests: any[] = [];
	const picture = (name: string, weight: string) => `<imageReference key="image" image="${name}" catalog="system"/><preferredSymbolConfiguration key="preferredSymbolConfiguration" weight="${weight}"/>`;
	const text = `<document type="com.apple.InterfaceBuilder3.CocoaTouch.XIB"><objects>
		<imageView id="im">${picture('star.fill', 'light')}</imageView>
		<button id="bn"><state key="normal">${picture('star.fill', 'bold')}</state><state key="selected">${picture('star.fill@heavy', 'bold')}</state></button>
	</objects></document>`;
	const session = createSession({ getText: () => text, getVersion: () => 1, post() {},
		loadAssets: async (names: any) => { requests.push(names); return {}; },
	});
	await session.onMessage({ type: 'ready' });
	expect(requests[0].symbols).toEqual(['star.fill@light', 'star.fill@bold']);
});

test('XIB roots keep their own canvas centers and expose shared nonvisual objects only once', async () => {
	const { session, posted } = setup(`<document type="com.apple.InterfaceBuilder3.CocoaTouch.XIB" targetRuntime="iOS.CocoaTouch"><objects>
		<placeholder placeholderIdentifier="IBFilesOwner" id="-1"/>
		<customObject id="obj" customClass="Store"/>
		<view id="a" userLabel="Account"><rect key="frame" width="300" height="160"/><point key="canvasLocation" x="-30" y="70"/></view>
		<window id="win" userLabel="Result"><simulatedNavigationBarMetrics key="simulatedTopBarMetrics"/></window>
	</objects></document>`);
	await session.onMessage({ type: 'ready' });
	const scenes = posted[1].scenes;
	expect(scenes.map((s: any) => s.objects.map((o: any) => [o.id, o.name]))).toEqual([
		[['-1', "File's Owner"], ['obj', 'Store'], ['a', 'Account']], [['win', 'Result']],
	]);
	expect(scenes[0]).toMatchObject({ initial: false, canvas: { x: -30, y: 70 }, title: 'Account' });
	expect(scenes[1]).toMatchObject({ title: 'Result', bars: { top: { mode: 'navigationBar' } } });
});

test('add a new window without a selection and edit its launch behavior in the same XIB', async () => {
	const { session, posted, text, errors } = setup(`<document type="com.apple.InterfaceBuilder3.CocoaTouch.XIB" targetRuntime="iOS.CocoaTouch"><objects>
		<placeholder placeholderIdentifier="IBFilesOwner" id="-1"/>
	</objects></document>`);
	await session.onMessage({ type: 'ready' });
	expect(posted[0].rootTypes).toContainEqual(expect.objectContaining({ kind: 'window', cls: 'UIWindow' }));
	await session.onMessage({ type: 'addTopLevel', kind: 'window' });
	const id = posted.find(message => message.type === 'focus')?.id;
	expect(id).toBeTruthy();
	await session.onMessage({ type: 'setField', id, field: 'visibleAtLaunch', value: true });
	expect(text()).toContain('visibleAtLaunch="YES"');
	await session.onMessage({ type: 'addTopLevel', kind: 'customObject' });
	expect(posted.filter(m => m.type === 'focus').at(-1).id).not.toBe(id);
	expect(text()).toContain('<customObject');
	expect(errors).toEqual([]);
	const story = setup();
	await story.session.onMessage({ type: 'ready' });
	await story.session.onMessage({ type: 'addTopLevel', kind: 'window' });
	expect(story.text()).toBe(fixture);
});

test('new main menu commands and controls can address First Responder without writing an outlet or a class', async () => {
	const { session, select, add, edit, send, text } = await paletteSession();
	const root = await add('menu');
	const menu = await select(root);
	expect(menu.connections.owner).toBeUndefined();
	await send({ type: 'addMenuCommand', id: root, revision: menu.revision, field: 'menuFile' });
	expect(session.doc.objects.get(root).children[0].children[0].tag).toBe('command');
	await select(root);
	const section = await add('menu');
	await edit('title', 'Navigation');
	const cmd = session.doc.objects.get(section).children[0].id;
	const controller = (await select(cmd)).connections.responder;
	await send({ type: 'connect', kind: 'action', source: cmd, controller, name: 'showDetails:', existing: true });
	expect(text()).toContain('selector="showDetails:" destination="' + controller + '"');
	expect((await select(cmd)).connections.responder).toBeUndefined();
	const home = await select('Btn-01-xyz');
	await send({ type: 'connect', kind: 'action', source: home.id, controller: home.connections.responder, name: 'copy:', existing: true });
	expect(home.connections.responder).not.toBe(controller);
	expect(text()).toContain('selector="copy:" destination="' + home.connections.responder + '" eventType="touchUpInside"');
});
