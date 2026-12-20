import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeConstraint } from '../lib/edit.js';
import * as structure from '../lib/structure.js';
import { openDocument } from '../lib/model.js';
import { applyEdits, attr, childrenNamed, elements } from '../lib/xml.js';
import { effectiveEntry, effectiveConstraint, setVariation } from '../lib/variations.js';

const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const compact = { widthClass: 'compact' };
const width = 'widthClass=compact';
const home = 'Hvw-01-abc', label = 'Ttl-lb-001', button = 'Btn-01-xyz', stack = 'Stk-01-mno';
const first = 'Cn1-01-yza', second = 'Cn2-01-bcd';
const frame = '<rect key="frame" x="1" y="2" width="30" height="40"/>';
const xib = (body: string) => `<document targetRuntime="iOS.CocoaTouch"><objects>${body}</objects></document>`;
const change = (text: string, id: string, key: string, value: boolean) =>
	applyEdits(text, setVariation(openDocument(text), id, key, 'installed', value));
const reopen = (text: string, edit: (doc: any) => any[]) => openDocument(applyEdits(text, edit(openDocument(text))));
const flags = (entry: any) => [effectiveEntry(entry, {}).installed, effectiveEntry(entry, compact).installed];
const refs = (owner: any, key: string) => childrenNamed(owner, 'variation').flatMap(v =>
	childrenNamed(v, 'mask').filter(m => attr(m, 'key') === key).flatMap(m => elements(m).map(i => attr(i, 'reference'))));

test('deleting a constraint removes its masks and outlet but keeps sibling references and comments', () => {
	const withOutlet = story.replace('<outlet property="titleLabel"', `<outlet property="top" destination="${first}" id="Out-02-zab"/><outlet property="titleLabel"`);
	let text = change(change(withOutlet, first, 'default', false), first, width, true);
	text = change(text, second, width, false).replace(`<include reference="${first}"`, `<!-- keep --><include reference="${first}"`);
	const next = reopen(text, doc => removeConstraint(doc, first));
	expect(next.text).not.toContain(first);
	expect(next.text).toContain('<!-- keep -->');
	expect(next.connections.has('Out-02-zab')).toBeFalse();
	expect(next.connections.get('Out-01-zab')?.destination).toBe(label);
	expect(effectiveConstraint(next.constraints.get(second), compact).isActive).toBeFalse();
});

test('view deletion clears membership and external constraint links even in an anonymous content view', () => {
	const raw = xib(`<collectionViewCell id="cell"><view key="contentView">
		<subviews><view id="v">${frame}</view><view id="w">${frame}</view></subviews>
		<constraints><constraint firstItem="v" firstAttribute="width" id="limit"/></constraints>
		<variation key="default"><mask key="subviews"><exclude reference="v"/><exclude reference="w"/></mask>
		<mask key="constraints"><exclude reference="limit"/></mask></variation>
	</view></collectionViewCell><placeholder id="-1"><connections><outlet property="c" destination="limit" id="out"/></connections></placeholder>`);
	const next = reopen(raw, doc => structure.deleteObject(doc, 'v'));
	expect(next.text).not.toContain('reference="v"');
	expect(next.text).not.toContain('limit');
	expect(flags(next.objects.get('w'))).toEqual([false, false]);
	const installed = reopen(next.text, doc => setVariation(doc, 'w', 'default', 'installed', true));
	expect(flags(installed.objects.get('w'))).toEqual([true, true]);
});

test('embedding multiple views moves their overrides to a single mask per size class', () => {
	let text = change(change(story, label, 'default', false), label, width, true);
	text = change(change(text, button, width, false), stack, width, false);
	const next = reopen(text, doc => structure.embed(doc, [label, button], 'stackView'));
	const owner = next.objects.get(label)!.parent;
	expect(flags(next.objects.get(label))).toEqual([false, true]);
	expect(flags(next.objects.get(button))).toEqual([true, false]);
	expect(refs(next.objects.get(home)!.el, 'subviews')).toEqual([stack]);
	expect(refs(owner.el, 'subviews').sort()).toEqual([button, label, label].sort());
	expect(childrenNamed(owner.el, 'variation')).toHaveLength(2);
});

test('a duplicate gets a fresh outer mask reference and remapped internal masks', () => {
	let text = change(change(story, stack, 'default', false), stack, width, true);
	text = change(text, 'Lb1-01-pqr', width, false);
	const next = reopen(text, doc => structure.duplicate(doc, stack));
	const copy = next.objects.get(home)!.children.find(e => e.tag === 'stackView' && e.id !== stack);
	expect(flags(copy)).toEqual([false, true]);
	expect(flags(copy.children[0])).toEqual([true, false]);
	expect(refs(copy.el, 'subviews')).toEqual([copy.children[0].id]);
	expect(flags(next.objects.get(stack))).toEqual([false, true]);
});

test('moving merges masks by trait and cleans up constraints, without dropping view outlets', () => {
	const withOutlet = story.replace('<outlet property="titleLabel"', `<outlet property="top" destination="${first}" id="Out-02-zab"/><outlet property="titleLabel"`);
	let text = change(change(withOutlet, label, 'default', false), label, width, true);
	text = change(change(text, first, 'default', false), 'Lb1-01-pqr', width, false);
	const next = reopen(text, doc => structure.moveTo(doc, label, stack));
	expect(flags(next.objects.get(label))).toEqual([false, true]);
	expect(flags(next.objects.get('Lb1-01-pqr'))).toEqual([true, false]);
	expect(next.text).not.toContain(first);
	expect(next.connections.get('Out-01-zab')?.destination).toBe(label);
	expect(refs(next.objects.get(home)!.el, 'subviews')).toEqual([]);
	expect(childrenNamed(next.objects.get(stack)!.el, 'variation')).toHaveLength(2);
});

test('a same-parent move changes order without dropping constraints or copying masks', () => {
	const text = change(change(story, label, width, false), first, width, false);
	const next = reopen(text, doc => structure.moveTo(doc, label, home));
	expect(next.objects.get(home)!.children.filter(c => c.kind === 'view').at(-1)?.id).toBe(label);
	expect(next.constraints.has(first)).toBeTrue();
	expect(refs(next.objects.get(home)!.el, 'subviews')).toEqual([label]);
	expect(refs(next.objects.get(home)!.el, 'constraints')).toEqual([first]);
});

test('moving to an empty view preserves default and both size classes with one non-overlapping edit', () => {
	const text = xib(`<view id="old"><subviews><view id="v">${frame}</view></subviews>
		<variation key="default"><mask key="subviews"><exclude reference="v"/></mask></variation>
		<variation key="widthClass=compact-heightClass=regular"><mask key="subviews"><include reference="v"/></mask></variation>
	</view><view key="view" id="new"/>`);
	const next = reopen(text, doc => structure.moveTo(doc, 'v', 'new'));
	const moved = next.objects.get('v');
	expect(moved?.parent?.id).toBe('new');
	expect(effectiveEntry(moved, {}).installed).toBeFalse();
	expect(effectiveEntry(moved, { ...compact, heightClass: 'regular' }).installed).toBeTrue();
});

test('equivalent compound keys merge without rewriting destination metadata or other references', () => {
	const source = xib(`<view id="old">${frame}<subviews><label id="v">${frame}</label></subviews>
		<variation key="widthClass=compact-heightClass=regular"><mask key="subviews"><exclude reference="v"/></mask></variation>
	</view><view id="new">${frame}<subviews><label id="neighbor">${frame}</label></subviews>
		<variation key="heightClass=regular-widthClass=compact" hidden="YES"><mask key="subviews">
			<!-- preserve --><exclude reference="neighbor"/></mask></variation>
	</view>`);
	const next = reopen(source, doc => structure.moveTo(doc, 'v', 'new'));
	const target = next.objects.get('new')!.el;
	expect(childrenNamed(target, 'variation')).toHaveLength(1);
	expect(refs(target, 'subviews').sort()).toEqual(['neighbor', 'v']);
	expect(next.text).toContain('key="heightClass=regular-widthClass=compact" hidden="YES"');
	expect(next.text).toContain('<!-- preserve -->');
});

test('moving a view does not silently activate a dangling destination mask', () => {
	const source = xib(`<view id="old">${frame}<subviews><label id="v">${frame}</label></subviews></view>
		<view id="new">${frame}<variation key="default"><mask key="subviews"><exclude reference="v"/></mask></variation></view>`);
	expect(() => structure.moveTo(openDocument(source), 'v', 'new')).toThrow(/destination.*mask/i);
});

test('deleting a constraint with a duplicate id does not detach outlets belonging to the other one', () => {
	const duplicate = story.replace(`id="${second}"`, `id="${first}"`);
	expect(() => structure.removeConstraint(openDocument(duplicate), first)).toThrow(/ambiguous/);
});

test('ambiguous or annotated memberships cannot silently be reassigned', () => {
	const text = change(story, label, width, false);
	const member = `<exclude reference="${label}"/>`;
	for (const bad of [member + member, `<exclude reference="${label}" extra="keep"/>`]) {
		const doc = openDocument(text.replace(member, bad));
		expect(() => structure.duplicate(doc, label)).toThrow(/mask|ambiguous/i);
		expect(() => structure.embed(doc, [label], 'view')).toThrow(/mask|ambiguous/i);
		expect(() => structure.moveTo(doc, label, stack)).toThrow(/mask|ambiguous/i);
	}
});
