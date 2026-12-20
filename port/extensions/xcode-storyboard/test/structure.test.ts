import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as s from '../lib/structure.js';
import { openDocument, frameOf } from '../lib/model.js';
import { applyEdits } from '../lib/xml.js';

const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const doc = openDocument(text);
const run = (edits: any[], base = text) => applyEdits(base, edits);

test('add puts a fixed-frame object into the subviews of a view or of a controller', () => {
	const { edits, id } = s.addObject(doc, 'Hvw-01-abc', 'label', { x: 30, y: 400 });
	const out = run(edits);
	const next = openDocument(out);
	expect(frameOf(next.objects.get(id).el)).toMatchObject({ x: 30, y: 400, width: 42, height: 21 });
	expect(out).toContain('fixedFrame="YES"');
	expect(next.objects.get(id).parent.id).toBe('Hvw-01-abc');
	const viaController = openDocument(run(s.addObject(doc, 'Hom-e1-vc1', 'button').edits));
	expect(viaController.objects.get('Hvw-01-abc').children.filter((c: any) => c.tag === 'button')).toHaveLength(2);
	expect(() => s.addObject(doc, 'Hvw-01-abc', 'evil')).toThrow(/Unknown/);
	expect(() => s.addObject(doc, 'Saf-01-vwx', 'label')).toThrow();
});

test('a leaf control cannot hold views', () => {
	expect(() => s.addObject(doc, 'Lb1-01-pqr', 'view')).toThrow(/cannot contain/);
});

test('delete removes the view, constraints that name it and connections that point at it', () => {
	const out = run(s.deleteObject(doc, 'Ttl-lb-001'));
	const next = openDocument(out);
	expect(next.objects.has('Ttl-lb-001')).toBe(false);
	expect(out).not.toContain('Ttl-lb-001');
	expect(out).not.toContain('titleLabel');
	expect(next.objects.get('Hvw-01-abc').constraints.map((c: any) => c.id)).toEqual(['Cn4-01-hij', 'Cn6-01-nop']);
	const scene = run(s.deleteObject(doc, 'Det-a1-vc2'));
	expect(scene).not.toContain('Dsc-03-ghi');
	expect(scene).not.toContain('<!--Detail-->');
	expect(scene).not.toContain('Sg1-01-jkl');
	expect(() => openDocument(scene)).not.toThrow();
});

test('duplicate gives the copy fresh ids, no connections and an offset frame', () => {
	const out = run(s.duplicate(doc, 'Btn-01-xyz'));
	const next = openDocument(out);
	const buttons = next.objects.get('Hvw-01-abc').children.filter((c: any) => c.tag === 'button');
	expect(buttons).toHaveLength(2);
	expect(buttons[1].id).not.toBe('Btn-01-xyz');
	expect(buttons[1].connections).toEqual([]);
	expect(frameOf(buttons[1].el)).toMatchObject({ x: 157, y: 178 });
	expect(next.ids.size).toBe(doc.ids.size + 1);
	const stack = openDocument(run(s.duplicate(doc, 'Stk-01-mno')));
	expect(stack.ids.size).toBe(doc.ids.size + 3);
});

test('reorder swaps neighbours and moves to the ends', () => {
	const order = (out: string) => openDocument(out).objects.get('Hvw-01-abc').children.filter((c: any) => c.kind === 'view').map((c: any) => c.tag);
	expect(order(run(s.reorder(doc, 'Ttl-lb-001', 'forward')))).toEqual(['button', 'label', 'stackView']);
	expect(order(run(s.reorder(doc, 'Ttl-lb-001', 'front')))).toEqual(['button', 'stackView', 'label']);
	expect(order(run(s.reorder(doc, 'Stk-01-mno', 'back')))).toEqual(['stackView', 'label', 'button']);
	expect(s.reorder(doc, 'Ttl-lb-001', 'backward')).toEqual([]);
});

test('embed wraps views in a stack view with relative frames', () => {
	const out = run(s.embed(doc, ['Ttl-lb-001', 'Btn-01-xyz'], 'stackView'));
	const next = openDocument(out);
	const stack = next.objects.get('Hvw-01-abc').children.find((c: any) => c.tag === 'stackView' && c.id !== 'Stk-01-mno');
	expect(stack.children.map((c: any) => c.id)).toEqual(['Ttl-lb-001', 'Btn-01-xyz']);
	expect(frameOf(stack.el)).toMatchObject({ x: 16, y: 119, width: 361, height: 84 });
	expect(frameOf(next.objects.get('Btn-01-xyz').el)).toMatchObject({ x: 131, y: 49 });
	expect(() => s.embed(doc, ['Ttl-lb-001', 'Lb1-01-pqr'], 'stackView')).toThrow(/share/);
});

test('embed in a navigation controller adds a scene and moves the initial marker', () => {
	const { edits, id } = s.embedInNavigation(doc, 'Det-a1-vc2');
	const out = run(edits);
	const next = openDocument(out);
	expect(next.scenes).toHaveLength(4);
	expect(next.objects.get(id).connections[0]).toMatchObject({ kind: 'relationship', destination: 'Det-a1-vc2' });
	const initial = openDocument(run(s.embedInNavigation(openDocument(text.replace('initialViewController="Nv1-aB-c2d"', 'initialViewController="Hom-e1-vc1"')), 'Hom-e1-vc1').edits));
	expect(initial.initialViewController).not.toBe('Hom-e1-vc1');
	expect(openDocument(out).connections.get('Sg1-01-jkl').destination).toBe(id);
});

test('move puts a view into another view and drops what tied it', () => {
	const out = run(s.moveTo(doc, 'Lb1-01-pqr', 'Hvw-01-abc'));
	const next = openDocument(out);
	expect(next.objects.get('Lb1-01-pqr').parent.id).toBe('Hvw-01-abc');
	expect(() => s.moveTo(doc, 'Stk-01-mno', 'Lb1-01-pqr')).toThrow(/cannot contain/);
	expect(() => s.moveTo(doc, 'Stk-01-mno', 'Stk-01-mno')).toThrow(/itself/);
});

test('constraints: pin, size, equal, align, center and ratio land in the right holder', () => {
	const added = (spec: any) => {
		const out = run(s.addConstraint(doc, spec).edits);
		return openDocument(out);
	};
	let next = added({ kind: 'pin', view: 'Stk-01-mno', edge: 'bottom', to: 'safeArea', constant: 20 });
	const pin = [...next.constraints.values()].find((c: any) => c.id !== undefined && !doc.constraints.has(c.id));
	expect(pin).toMatchObject({ first: 'Saf-01-vwx', firstAttribute: 'bottom', second: 'Stk-01-mno', secondAttribute: 'bottom', constant: 20 });
	expect(pin.owner.id).toBe('Hvw-01-abc');
	next = added({ kind: 'size', view: 'Btn-01-xyz', attribute: 'height', constant: 44 });
	expect([...next.constraints.values()].find((c: any) => !doc.constraints.has(c.id))).toMatchObject({ firstAttribute: 'height', constant: 44 });
	expect(next.objects.get('Btn-01-xyz').constraints).toHaveLength(1);
	next = added({ kind: 'equal', views: ['Lb1-01-pqr', 'Lb2-01-stu'], attribute: 'width' });
	expect([...next.constraints.values()].find((c: any) => !doc.constraints.has(c.id)).owner.id).toBe('Stk-01-mno');
	next = added({ kind: 'center', view: 'Ttl-lb-001', axis: 'both' });
	expect([...next.constraints.values()].filter((c: any) => !doc.constraints.has(c.id)).map((c: any) => c.firstAttribute)).toEqual(['centerX', 'centerY']);
	next = added({ kind: 'ratio', view: 'Stk-01-mno', ratio: '16:9' });
	expect(next.objects.get('Stk-01-mno').constraints[0].multiplier).toBe('16:9');
	next = added({ kind: 'align', views: ['Ttl-lb-001', 'Btn-01-xyz'], attribute: 'centerY' });
	expect([...next.constraints.values()].find((c: any) => !doc.constraints.has(c.id))).toMatchObject({ firstAttribute: 'centerY', second: 'Btn-01-xyz' });
	expect(() => s.addConstraint(doc, { kind: 'pin', view: 'Stk-01-mno', edge: 'diagonal' })).toThrow(/edge/);
	expect(() => s.addConstraint(doc, { kind: 'ratio', view: 'Stk-01-mno', ratio: 'x' })).toThrow(/ratio/);
	expect(() => s.addConstraint(doc, { kind: 'nope' })).toThrow(/Unknown/);
});

test('adding two constraints is one edit for empty holders and margin pins use only the container margin', () => {
	const base = '<document targetRuntime="iOS.CocoaTouch"><objects><view id="parent"><rect key="frame" width="400" height="700"/><subviews><view id="child" fixedFrame="YES"><rect key="frame" x="8" y="18" width="80" height="32"/></view></subviews><constraints/></view></objects></document>';
	for (const holder of ['<constraints/>', '<constraints><!-- note --></constraints>']) {
		const source = base.replace('<constraints/>', holder);
		const centered = s.addConstraint(openDocument(source), { kind: 'center', view: 'child', axis: 'both' });
		const out = run(centered.edits, source);
		const reopened = openDocument(out);
		expect(reopened.constraints.size).toBe(2);
		expect(reopened.constraints.get(centered.id).firstAttribute).toBe('centerX');
		expect(out.includes('<!-- note -->')).toBe(holder.includes('<!-- note -->'));
		expect(out).not.toContain('fixedFrame');
		expect(out).toContain('translatesAutoresizingMaskIntoConstraints="NO"');
	}
	for (const edge of ['top', 'leading', 'trailing', 'bottom']) {
		const added = s.addConstraint(openDocument(base), { kind: 'pin', view: 'child', edge, to: 'superview', margin: true, constant: 8 });
		const c = openDocument(run(added.edits, base)).constraints.get(added.id);
		expect({ [c.first]: c.firstAttribute, [c.second]: c.secondAttribute }).toEqual({ child: edge, parent: edge + 'Margin' });
	}
	expect(() => s.addConstraint(doc, { kind: 'equal', views: ['Ttl-lb-001', 'Ttl-lb-001'], attribute: 'width' })).toThrow(/two different/);
	expect(() => s.addConstraint(doc, { kind: 'ratio', view: 'Btn-01-xyz', ratio: '0:9' })).toThrow(/ratio/);
});

test('constraint creation stays inside one view tree and rejects ambiguous endpoints', () => {
	expect(() => s.addConstraint(doc, { kind: 'equal', views: ['Tbl-01-jkl', 'Ctv-01-stu'], attribute: 'width' })).toThrow(/prototype/);
	const spec = { kind: 'align', views: ['Btn-01-xyz', 'Hvw-01-abc'], attribute: 'centerY' };
	const added = s.addConstraint(doc, spec);
	expect(openDocument(run(added.edits)).constraints.get(added.id).owner.id).toBe('Hvw-01-abc');
	expect(() => s.addConstraint(openDocument(text.replace('Lb1-01-pqr', 'Btn-01-xyz')), spec)).toThrow(/ambiguous/);
	expect(() => s.addConstraint(doc, { kind: 'pin', view: 'Btn-01-xyz', to: 'safeArea', edge: 'top', margin: true })).toThrow(/margin/);
});
