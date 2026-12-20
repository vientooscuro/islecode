import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brokenConnections, frameOf, openDocument, segues, userDefinedAttributes, variationsOf, walk } from '../lib/model.js';

const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const doc = openDocument(text);

test('reads the document header', () => {
	expect(doc.kind).toBe('storyboard');
	expect(doc.platform).toBe('ios');
	expect(doc.supported).toBe(true);
	expect(doc.initialViewController).toBe('Nv1-aB-c2d');
	expect(doc.device).toEqual({ id: 'retina6_12', orientation: 'portrait', appearance: 'light' });
	expect(doc.resources.systemColors.map((c: any) => c.name)).toEqual(['labelColor', 'systemBackgroundColor']);
});

test('lists scenes with their controllers, comments and canvas locations', () => {
	expect(doc.scenes.map((s: any) => [s.id, s.comment, s.controller.tag, s.canvas.x, s.canvas.y])).toEqual([
		['Nsc-01-abc', 'Navigation Controller', 'navigationController', -420, 75],
		['Hsc-02-def', 'Home', 'viewController', 420, 75],
		['Dsc-03-ghi', 'Detail', 'tableViewController', 1260, 75],
	]);
	expect(doc.scenes[1].objects.map((o: any) => o.kind)).toEqual(['controller', 'placeholder']);
});

test('builds the view hierarchy with frames', () => {
	const home = doc.scenes[1].controller;
	const view = home.children.find((c: any) => c.tag === 'view');
	expect(view.id).toBe('Hvw-01-abc');
	expect(view.children.filter((c: any) => c.kind === 'view').map((c: any) => c.tag)).toEqual(['label', 'button', 'stackView']);
	expect(frameOf(doc.objects.get('Ttl-lb-001').el)).toMatchObject({ x: 16, y: 119, width: 361, height: 29 });
	const ids = [...walk(doc.scenes[1].objects)].map((e: any) => e.id);
	expect(ids).toContain('Lb2-01-stu');
	expect(ids).toContain('Saf-01-vwx');
});

test('reads constraints with their defaults', () => {
	const view = doc.objects.get('Hvw-01-abc');
	expect(view.constraints).toHaveLength(8);
	expect(view.constraints[3]).toMatchObject({ first: 'Btn-01-xyz', firstAttribute: 'centerX', relation: 'equal', constant: 0, multiplier: '1', priority: 1000 });
	expect(doc.constraints.get('Cn5-01-klm').constant).toBe(20);
});

test('reads outlets, collections, actions and segues', () => {
	const home = doc.objects.get('Hom-e1-vc1');
	expect(home.connections.map((c: any) => [c.kind, c.property])).toEqual([['outlet', 'titleLabel'], ['outletCollection', 'rows'], ['outletCollection', 'rows']]);
	const button = doc.objects.get('Btn-01-xyz');
	expect(button.connections.map((c: any) => c.kind)).toEqual(['action', 'segue']);
	expect(button.connections[0]).toMatchObject({ selector: 'goTapped:', eventType: 'touchUpInside', destination: 'Hom-e1-vc1' });
	const found = segues(doc);
	expect(found.map((s: any) => [s.connection.segueKind, s.fromScene.id, s.toScene.id])).toEqual([
		['relationship', 'Nsc-01-abc', 'Hsc-02-def'],
		['show', 'Hsc-02-def', 'Dsc-03-ghi'],
	]);
});

test('reads runtime attributes and size class variations', () => {
	expect(userDefinedAttributes(doc.objects.get('Ttl-lb-001').el).map((a: any) => [a.type, a.keyPath, a.value])).toEqual([['string', 'accessibilityIdentifier', 'title']]);
	expect(variationsOf(doc.objects.get('Hvw-01-abc').el).map((v: any) => [v.key, v.traits])).toEqual([['default', {}], ['heightClass=compact', { heightClass: 'compact' }]]);
});

test('finds a connection whose destination is gone', () => {
	expect(brokenConnections(doc)).toEqual([]);
	const broken = openDocument(text.replace('destination="Ttl-lb-001" id="Out-01-zab"', 'destination="Zzz-zz-zzz" id="Out-01-zab"'));
	expect(brokenConnections(broken).map((b: any) => b.connection.id)).toEqual(['Out-01-zab']);
});

test('prototype cells and their content views are in the hierarchy', () => {
	const table = doc.objects.get('Tbl-01-jkl');
	expect(table.children.map((c: any) => c.tag)).toEqual(['tableViewCell']);
	expect([...walk(table.children)].map((e: any) => e.tag)).toEqual(['tableViewCell', 'tableViewCellContentView', 'label']);
});

test('an AppKit document opens but is not supported on the canvas', () => {
	const mac = openDocument('<?xml version="1.0"?>\n<document type="com.apple.InterfaceBuilder3.Cocoa.XIB" version="3.0" targetRuntime="MacOSX.Cocoa"><objects><customObject id="-2"/></objects></document>');
	expect(mac.platform).toBe('macos');
	expect(mac.supported).toBe(false);
	expect(mac.topLevel).toHaveLength(1);
});

test('a file that is not an Interface Builder document is refused', () => {
	expect(() => openDocument('<plist/>')).toThrow(/Interface Builder/);
});
