import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as edit from '../lib/edit.js';
import { openDocument } from '../lib/model.js';
import { applyEdits } from '../lib/xml.js';

const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const doc = openDocument(text);
const run = (edits: any[]) => applyEdits(text, edits);
const lineOf = (out: string, id: string) => out.split('\n').find(line => line.includes(`id="${id}"`))?.trim();

test('setFrame changes only the named keys, keeping their order', () => {
	const out = run(edit.setFrame(doc, 'Ttl-lb-001', { x: 20, width: 300.5 }));
	expect(lineOf(out, 'Ttl-lb-001')).toContain('text="Hello, Storyboard"');
	expect(out).toContain('<rect key="frame" x="20" y="119" width="300.5" height="29"/>');
	expect(() => edit.setFrame(doc, 'Ttl-lb-001', { width: -1 })).toThrow(/negative/);
	expect(() => edit.setFrame(doc, 'Ttl-lb-001', { x: NaN })).toThrow(/valid/);
	expect(() => edit.setFrame(doc, 'Saf-01-vwx', { x: 1 })).toThrow(/no frame/);
});

test('constraints: a default value removes its attribute, others are written', () => {
	expect(lineOf(run(edit.setConstraint(doc, 'Cn1-01-yza', 'constant', 24)), 'Cn1-01-yza')).toContain('constant="24"');
	expect(lineOf(run(edit.setConstraint(doc, 'Cn1-01-yza', 'constant', 0)), 'Cn1-01-yza')).not.toContain('constant');
	expect(lineOf(run(edit.setConstraint(doc, 'Cn1-01-yza', 'priority', 750)), 'Cn1-01-yza')).toContain('priority="750" id=');
	expect(lineOf(run(edit.setConstraint(doc, 'Cn1-01-yza', 'relation', 'greaterThanOrEqual')), 'Cn1-01-yza')).toContain('relation="greaterThanOrEqual"');
	expect(lineOf(run(edit.setConstraint(doc, 'Cn1-01-yza', 'multiplier', '16:9')), 'Cn1-01-yza')).toContain('multiplier="16:9"');
	expect(lineOf(run(edit.setConstraint(doc, 'Cn1-01-yza', 'isActive', false)), 'Cn1-01-yza')).toContain('isActive="NO"');
	expect(() => edit.setConstraint(doc, 'Cn1-01-yza', 'multiplier', '0')).toThrow();
	expect(() => edit.setConstraint(doc, 'Cn1-01-yza', 'priority', 0)).toThrow();
	expect(() => edit.setConstraint(doc, 'Cn1-01-yza', 'relation', 'x')).toThrow();
	expect(() => edit.setConstraint(doc, 'Zzz', 'constant', 1)).toThrow(/gone/);
});

test('removing a constraint or a connection removes its line, and an emptied container', () => {
	const out = run(edit.removeConstraint(doc, 'Cn1-01-yza'));
	expect(out.split('\n').length).toBe(text.split('\n').length - 1);
	expect(out).not.toContain('Cn1-01-yza');
	const noOutlets = run(edit.removeConnection(doc, 'Act-01-ghi'));
	expect(noOutlets).not.toContain('goTapped');
	expect(noOutlets).toContain('<segue destination="Det-a1-vc2" kind="show"');
	const emptied = openDocument(noOutlets);
	const noSegue = applyEdits(noOutlets, edit.removeConnection(emptied, 'Sg1-01-jkl'));
	const button = noSegue.slice(noSegue.indexOf('<button'), noSegue.indexOf('</button>'));
	expect(button).not.toContain('connections');
});

test('runtime attributes: add (creating the container), set, remove (dropping it)', () => {
	let out = run(edit.addRuntime(doc, 'Btn-01-xyz', { type: 'number', keyPath: 'layer.cornerRadius', value: 8 }));
	expect(out).toContain('<userDefinedRuntimeAttributes>\n                                    <userDefinedRuntimeAttribute type="number" keyPath="layer.cornerRadius">\n                                        <integer key="value" value="8"/>\n                                    </userDefinedRuntimeAttribute>\n                                </userDefinedRuntimeAttributes>');
	expect(out.indexOf('userDefinedRuntimeAttributes')).toBeLessThan(out.indexOf('<connections>', out.indexOf('Btn-01-xyz')));
	const next = openDocument(out);
	out = applyEdits(out, edit.addRuntime(next, 'Btn-01-xyz', { type: 'boolean', keyPath: 'clipsToBounds', value: true }));
	expect(out).toContain('keyPath="clipsToBounds" value="YES"');
	const third = openDocument(out);
	expect(applyEdits(out, edit.setRuntime(third, 'Btn-01-xyz', 0, { type: 'string', keyPath: 'accessibilityLabel', value: 'x' }))).toContain('<userDefinedRuntimeAttribute type="string" keyPath="accessibilityLabel" value="x"/>');
	const gone = applyEdits(text, edit.removeRuntime(doc, 'Ttl-lb-001', 0));
	expect(gone).not.toContain('userDefinedRuntimeAttributes');
	expect(() => edit.addRuntime(doc, 'Btn-01-xyz', { type: 'string', keyPath: 'a b', value: 'x' })).toThrow(/key path/);
	expect(() => edit.addRuntime(doc, 'Btn-01-xyz', { type: 'evil', keyPath: 'a', value: 'x' })).toThrow(/type/);
	expect(() => edit.removeRuntime(doc, 'Btn-01-xyz', 0)).toThrow(/gone/);
});

test('the initial controller is a document attribute, and only a controller qualifies', () => {
	expect(run(edit.setInitial(doc, 'Hom-e1-vc1'))).toContain('initialViewController="Hom-e1-vc1"');
	expect(() => edit.setInitial(doc, 'Ttl-lb-001')).toThrow(/controller/);
});

test('the initial controller can be cleared without unsetting another scene on a stale edit', () => {
	const id = 'Nv1-aB-c2d';
	expect(edit.setInitial(doc, id, true)).toEqual([]);
	expect(edit.setInitial(doc, 'Hom-e1-vc1', false)).toEqual([]);
	const cleared = run(edit.setInitial(doc, id, false));
	expect(cleared).toEqual(text.replace(' initialViewController="Nv1-aB-c2d"', ''));
	const next = openDocument(cleared);
	expect(edit.setInitial(next, id, false)).toEqual([]);
	const selected = applyEdits(cleared, edit.setInitial(next, 'Hom-e1-vc1'));
	expect(openDocument(selected).initialViewController).toBe('Hom-e1-vc1');
	expect(edit.setInitial(openDocument(selected), id, false)).toEqual([]);
});

test('the initial controller accepts only a unique root scene controller in a storyboard', () => {
	const xib = openDocument('<document type="com.apple.InterfaceBuilder3.CocoaTouch.XIB" targetRuntime="iOS.CocoaTouch"><objects><viewController id="test"/></objects></document>');
	expect(() => edit.setInitial(xib, 'test')).toThrow(/storyboard/i);
	const duplicate = openDocument(text.replace('id="Hom-e1-vc1"', 'id="Nv1-aB-c2d"'));
	expect(() => edit.setInitial(duplicate, 'Nv1-aB-c2d')).toThrow();
	const secondary = openDocument(text.replace('<navigationBar key="navigationBar"', '<viewController id="extra"/><navigationBar key="navigationBar"'));
	expect(() => edit.setInitial(secondary, 'extra')).toThrow();
	expect(() => edit.setInitial(doc, 'Nv1-aB-c2d', 'false' as any)).toThrow();
	const launch = openDocument(text.replace('<document ', '<document launchScreen="YES" '));
	expect(() => edit.setInitial(launch, 'Nv1-aB-c2d', false)).toThrow(/launch screen/i);
});
