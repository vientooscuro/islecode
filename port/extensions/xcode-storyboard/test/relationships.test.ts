import { expect, test } from 'bun:test';
import { validate } from '../messages';
import { addSegue } from '../lib/codeconn';
import { connectionFields, setConnection } from '../lib/connection-fields';
import { removeConnection } from '../lib/edit';
import { inspect } from '../lib/inspect';
import { openDocument } from '../lib/model';
import { addObject, addScene } from '../lib/structure';
import { newStoryboard } from '../lib/templates';
import { applyEdits } from '../lib/xml';

function fixture() {
	let doc = openDocument(newStoryboard());
	const apply = edits => doc = openDocument(applyEdits(doc.text, edits));
	const add = ({ id, edits }) => { apply(edits); return id; };
	const scene = kind => add(addScene(doc, kind));
	const link = (from, to, relationship) => apply(addSegue(doc, { from, to, kind: 'relationship', relationship }));
	const first = id => doc.objects.get(id).connections[0];
	const choices = id => connectionFields(doc, first(id).id).find(f => f.id === 'destination').values;
	return { get doc() { return doc; }, scene, link, apply, first, choices, add };
}

test('relationships reject an occupied slot, a second parent, the initial scene and nested cycles', () => {
	const f = fixture();
	const tabs = f.scene('tabBarController');
	const split = f.scene('splitViewController');
	const nav = f.scene('navigationController');
	const other = f.scene('tableViewController');
	f.link(tabs, split, 'viewControllers');
	f.link(split, nav, 'compactViewController');
	expect(f.choices(nav)).not.toContain(tabs);
	expect(f.choices(nav)).not.toContain(split);
	expect(f.choices(nav)).toContain(other);
	expect(f.choices(nav)).not.toContain(f.doc.initialViewController);
	expect(() => f.link(split, other, 'compactViewController')).toThrow();
	expect(() => f.link(nav, other, 'viewControllers')).toThrow();
	expect(() => f.link(tabs, nav, 'viewControllers')).toThrow();
	expect(() => f.link(tabs, f.doc.initialViewController, 'viewControllers')).toThrow();
	expect(() => setConnection(f.doc, f.first(nav).id, 'destination', tabs)).toThrow();
	expect(inspect(f.doc, split).connections.relationships.roles.map(r => r.value)).toEqual(['supplementaryViewController']);
	const root = f.first(nav);
	f.apply(removeConnection(f.doc, root.id));
	expect(inspect(f.doc, nav).connections.relationships.roles[0].value).toBe('rootViewController');
	f.link(nav, other, 'rootViewController');
	expect(f.first(nav).destination).toBe(other);
	expect(f.doc.objects.has(root.destination)).toBe(true);
	expect(inspect(f.doc, other).connections.incoming.map(c => c.id)).toContain(f.first(nav).id);
});

test('container views reconnect only to free scenes and never create an ownership loop', () => {
	const f = fixture();
	const host = f.scene('viewController');
	const view = f.doc.objects.get(host).children.find(c => c.tag === 'view');
	const embedded = f.add(addObject(f.doc, view.id, 'containerView'));
	const tabs = f.scene('tabBarController');
	const link = f.first(embedded);
	expect(link.segueKind).toBe('embed');
	f.apply(setConnection(f.doc, link.id, 'destination', tabs));
	expect(f.first(embedded).destination).toBe(tabs);
	expect(() => f.link(tabs, host, 'viewControllers')).toThrow();
	expect(() => addSegue(f.doc, { from: embedded, to: link.destination, kind: 'embed' })).toThrow();
	f.apply(removeConnection(f.doc, link.id));
	f.apply(addSegue(f.doc, { from: embedded, to: link.destination, kind: 'embed' }));
	expect(f.first(embedded).destination).toBe(link.destination);
	expect(() => addSegue(f.doc, { from: view.id, to: tabs, kind: 'embed' })).toThrow();
});

test('relationship messages carry only known roles for relationship segues', () => {
	const base = { type: 'addSegue', revision: 7, from: 'Nav-aa-000', to: 'Tab-ab-111' };
	const valid = { ...base, kind: 'relationship', relationship: 'rootViewController' };
	expect(validate(valid)).toEqual(valid);
	expect(validate({ ...base, kind: 'embed' })).toBeDefined();
	expect(validate({ ...base, kind: 'relationship' })).toBeUndefined();
	expect(validate({ ...valid, kind: 'show' })).toBeUndefined();
	expect(validate({ ...valid, relationship: '__proto__' })).toBeUndefined();
});
