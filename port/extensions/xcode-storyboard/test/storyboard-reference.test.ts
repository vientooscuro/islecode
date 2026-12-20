import { expect, test } from 'bun:test';
import { validate } from '../messages.js';
import { addSegue, connectionElement } from '../lib/codeconn.js';
import { connectionFields, setConnection } from '../lib/connection-fields.js';
import { addRuntime, removeRuntime, setFrame, setInitial, setRuntime } from '../lib/edit.js';
import { inspect } from '../lib/inspect.js';
import { brokenConnections, openDocument, segues } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, addScene, deleteObject, embedInNavigation, kindsFor } from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';
import { applyEdits, attr, child } from '../lib/xml.js';

const kind = 'viewControllerPlaceholder';
const id = 'Ref-01-abc';
const scene = `<scene sceneID="Ref-02-abc">
  <objects>
    <viewControllerPlaceholder storyboardIdentifier="Local" storyboardName="Shop" referencedIdentifier="Details" bundleIdentifier="org.example.Shop" userLabel="Favourite" future="keep" id="${id}" sceneMemberID="viewController">
      <!-- Preserve metadata -->
      <future key="extra" value="keep"/>
    </viewControllerPlaceholder>
    <placeholder placeholderIdentifier="IBFirstResponder" id="Ref-03-abc" sceneMemberID="firstResponder"/>
  </objects>
  <point key="canvasLocation" x="840" y="0"/>
</scene>`;
const source = newStoryboard().replace('</scenes>', scene + '</scenes>');
const edit = (text: string, key: string, value: unknown) => {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id)!, key, value));
};

test('a storyboard reference is a scene with its own ID and no local view hierarchy', () => {
	const message = { type: 'addScene', kind };
	expect(validate(message)).toEqual(message);
	const empty = newStoryboard().replace(/ initialViewController="[^"]+"/, '').replace(/<scenes>[\s\S]*?<\/scenes>/, '<scenes/>');
	const first = addScene(openDocument(empty), kind);
	const doc = openDocument(applyEdits(empty, first.edits));
	const ref = doc.scenes[0].controller;
	expect(doc.initialViewController).toBe(first.id);
	expect(ref.id).toBe(first.id);
	expect(ref.reference).toEqual({ storyboard: '', identifier: '', bundle: '' });
	expect(attr(ref.el, 'storyboardIdentifier')).toBe('StoryboardReference');
	expect(child(ref.el, 'view')).toBeUndefined();
	expect(doc.scenes[0].objects.some(item => attr(item.el, 'placeholderIdentifier') === 'IBFirstResponder')).toBe(true);
	const second = addScene(doc, kind);
	const next = openDocument(applyEdits(doc.text, second.edits));
	expect(attr(next.objects.get(second.id)!.el, 'storyboardIdentifier')).toBe('StoryboardReference2');
	expect(next.initialViewController).toBe(first.id);
	expect(next.duplicates).toBeUndefined();
});

test('the inspector distinguishes local identity from the target and preserves unrelated XML', () => {
	const info = inspect(openDocument(source), id)!;
	expect(info.title).toBe('Storyboard Reference');
	expect(info.identity.find(f => f.id === 'storyboardIdentifier').value).toBe('Local');
	expect(info.sections[0].fields.map(f => [f.label, f.value])).toEqual([
		['Storyboard', 'Shop'], ['Referenced ID', 'Details'], ['Bundle', 'org.example.Shop'],
	]);
	expect(info.size).toBeUndefined();
	expect(info.initial).toBe(false);
	expect(info.library).toEqual([]);
	expect(info.canHaveRuntime).toBe(false);
	const renamed = edit(source, 'storyboardName', 'Books & "Music"');
	expect(renamed).toBe(source.replace('storyboardName="Shop"', 'storyboardName="Books &amp; &quot;Music&quot;"'));
	const reset = edit(edit(renamed, 'referencedIdentifier', ''), 'bundleIdentifier', '');
	expect(reset).toBe(renamed.replace(' referencedIdentifier="Details" bundleIdentifier="org.example.Shop"', ''));
	const doc = openDocument(edit(edit(reset, 'referencedIdentifier', 'Remote'), 'storyboardIdentifier', 'Bridge'));
	expect(doc.objects.get(id)!.reference).toEqual({ storyboard: 'Books & "Music"', identifier: 'Remote', bundle: '' });
	expect(attr(doc.objects.get(id)!.el, 'storyboardIdentifier')).toBe('Bridge');
	expect(edit(doc.text, 'storyboardName', '')).not.toContain('storyboardName=');
});

test('an inbound segue can select a reference, switch targets and be cleaned up with the scene', () => {
	let doc = openDocument(source);
	const from = doc.initialViewController!;
	doc = openDocument(applyEdits(doc.text, addSegue(doc, { from, to: id, kind: 'show', identifier: 'Open' })));
	const link = segues(doc)[0].connection.id;
	expect(inspect(doc, id)!.connections.incoming[0].id).toBe(link);
	expect(connectionFields(doc, link).find(f => f.id === 'destination')!.values).toContain(id);
	const other = addScene(doc, kind);
	doc = openDocument(applyEdits(doc.text, other.edits));
	doc = openDocument(applyEdits(doc.text, setConnection(doc, link, 'destination', other.id)));
	expect(segues(doc)[0].to.id).toBe(other.id);
	doc = openDocument(applyEdits(doc.text, setInitial(doc, other.id)));
	expect(inspect(doc, other.id)!.initial).toBe(true);
	doc = openDocument(applyEdits(doc.text, deleteObject(doc, other.id)));
	expect(doc.initialViewController).toBeUndefined();
	expect(segues(doc)).toEqual([]);
	expect(brokenConnections(doc)).toEqual([]);
	expect(doc.text).toContain(scene);
});

test('only supported, unambiguous storyboard scenes accept reference edits', () => {
	for (const text of [
		source.replace('<document ', '<document launchScreen="YES" '),
		source.replace('.Storyboard.XIB', '.XIB'),
		source.replace('iOS.CocoaTouch', 'MacOSX.Cocoa'),
	]) {
		const doc = openDocument(text);
		expect(() => addScene(doc, kind)).toThrow();
		expect(() => edit(text, 'storyboardName', 'New')).toThrow();
		expect(() => setInitial(doc, id)).toThrow();
		expect(() => deleteObject(doc, id)).toThrow();
		expect(inspect(doc, id)!.identity).toEqual([]);
		expect(inspect(doc, id)!.initial).toBeUndefined();
	}
	expect(() => addScene(openDocument(newXib()), kind)).toThrow();
	expect(() => edit(source.replace('</scenes>', scene + '</scenes>'), 'storyboardName', 'New')).toThrow();
	const orphan = source.replace(`id="${id}" sceneMemberID="viewController"`, `id="${id}"`)
		.replace('<!-- Preserve metadata -->', '<rect key="frame" x="0" y="0" width="1" height="1"/>');
	expect(() => edit(orphan, 'userLabel', 'New')).toThrow();
	expect(() => edit(orphan, 'horizontalHuggingPriority', 400)).toThrow();
});

test('a reference refuses local hierarchy, arbitrary fields and runtime edits, preserving imported data', () => {
	const text = source.replace('<!-- Preserve metadata -->', `<rect key="frame" x="0" y="0" width="1" height="1"/>
      <userDefinedRuntimeAttributes><userDefinedRuntimeAttribute type="string" keyPath="name" value="Imported"/></userDefinedRuntimeAttributes>`);
	const doc = openDocument(text);
	expect(kindsFor(doc, id)).toEqual([]);
	expect(() => addObject(doc, id, 'view')).toThrow();
	expect(() => embedInNavigation(doc, id)).toThrow();
	expect(() => setFrame(doc, id, { width: 5 })).toThrow();
	const spec = { type: 'string', keyPath: 'name', value: 'Changed' };
	expect(() => addRuntime(doc, id, spec)).toThrow();
	expect(() => setRuntime(doc, id, 0, spec)).toThrow();
	expect(() => removeRuntime(doc, id, 0)).toThrow();
	expect(inspect(doc, id)!.runtime).toEqual([]);
	for (const key of ['type', 'targetRuntime', 'sceneMemberID', 'id', 'future', 'simulatedSizeMode']) {
		expect(() => edit(text, key, 'changed')).toThrow();
	}
	expect(edit(text, 'userLabel', 'Target')).toBe(text.replace('userLabel="Favourite"', 'userLabel="Target"'));
});

test('reference edits validate names, keep external IDs independent and refuse conflicting XML values', () => {
	for (const name of ['../Shop', 'shop\\Main', 'file:Other', '   ', 'N\nM']) {
		expect(() => edit(source, 'storyboardName', name)).toThrow();
	}
	expect(() => edit(source, 'bundleIdentifier', 'org..test')).toThrow();
	const occupied = source.replace('<viewController ', '<viewController storyboardIdentifier="Remote" ');
	expect(() => edit(occupied, 'storyboardIdentifier', 'Remote')).toThrow();
	const doc = openDocument(occupied);
	expect(() => setField(doc, doc.scenes[0].controller, 'storyboardIdentifier', 'Local')).toThrow();
	expect(edit(occupied, 'referencedIdentifier', 'Remote')).toContain('referencedIdentifier="Remote"');
	const keyed = source.replace('<!-- Preserve metadata -->', '<string key="storyboardName">Old &amp; New</string>');
	expect(() => edit(keyed, 'storyboardName', 'Other')).toThrow();
	const single = keyed.replace(' storyboardName="Shop"', '');
	expect(openDocument(single).objects.get(id)!.reference.storyboard).toBe('Old & New');
	expect(edit(single, 'storyboardName', 'Other')).toBe(single.replace('Old &amp; New', 'Other'));
});

test('a reference is a named destination only and never connects to local code', () => {
	const doc = openDocument(source);
	const other = doc.initialViewController;
	expect(inspect(doc, id).connections.owner).toBeUndefined();
	expect(() => addSegue(doc, { from: id, to: other, kind: 'show' })).toThrow(/destination/);
	expect(() => connectionElement(doc, 'outlet', { controller: id, source: 'Ref-03-abc', name: 'item' })).toThrow(/reference/);
	expect(() => connectionElement(doc, 'action', { source: id, controller: id, name: 'item' })).toThrow(/reference/);
	const broken = openDocument(source.replace('id="Ref-03-abc"', 'id="Ref-01-abc"'));
	expect(() => addSegue(broken, { from: other, to: id, kind: 'show' })).toThrow(/controller/);
});
