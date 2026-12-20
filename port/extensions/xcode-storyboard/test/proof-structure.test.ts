import { afterAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { compile } from '../lib/ibtool.js';
import * as edit from '../lib/edit.js';
import * as s from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';
import * as cc from '../lib/codeconn.js';
import { updateFrames } from '../lib/frames.js';
import { openDocument } from '../lib/model.js';
import { applyEdits } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());
const dir = join(import.meta.dir, 'fixtures');
const main = readFileSync(join(dir, 'Main.storyboard'), 'utf8');
const cell = readFileSync(join(dir, 'Cell.xib'), 'utf8');

// Every edit kind that changes structure, constraints, connections or frames, on a storyboard and on a xib.
const CASES: [string, string, (d: any) => any[]][] = [
	['add label', main, d => s.addObject(d, 'Hvw-01-abc', 'label', { x: 30, y: 400 }).edits],
	['add stepper through controller', main, d => s.addObject(d, 'Hom-e1-vc1', 'stepper', { x: 10, y: 300 }).edits],
	['delete view', main, d => s.deleteObject(d, 'Ttl-lb-001')],
	['delete scene', main, d => s.deleteObject(d, 'Det-a1-vc2')],
	['duplicate button', main, d => s.duplicate(d, 'Btn-01-xyz')],
	['duplicate stack', main, d => s.duplicate(d, 'Stk-01-mno')],
	['reorder forward', main, d => s.reorder(d, 'Ttl-lb-001', 'forward')],
	['reorder front', main, d => s.reorder(d, 'Ttl-lb-001', 'front')],
	['embed in stack', main, d => s.embed(d, ['Ttl-lb-001', 'Btn-01-xyz'], 'stackView')],
	['embed in view', main, d => s.embed(d, ['Ttl-lb-001'], 'view')],
	['embed in navigation controller', main, d => s.embedInNavigation(d, 'Det-a1-vc2').edits],
	['move to another view', main, d => s.moveTo(d, 'Lb1-01-pqr', 'Hvw-01-abc')],
	['pin to safe area', main, d => s.addConstraint(d, { kind: 'pin', view: 'Stk-01-mno', edge: 'bottom', to: 'safeArea', constant: 20 }).edits],
	['pin to a sibling', main, d => s.addConstraint(d, { kind: 'pin', view: 'Btn-01-xyz', edge: 'leading', to: 'Ttl-lb-001', constant: 8 }).edits],
	['size', main, d => s.addConstraint(d, { kind: 'size', view: 'Btn-01-xyz', attribute: 'height', constant: 44 }).edits],
	['equal widths', main, d => s.addConstraint(d, { kind: 'equal', views: ['Lb1-01-pqr', 'Lb2-01-stu'], attribute: 'width' }).edits],
	['align', main, d => s.addConstraint(d, { kind: 'align', views: ['Ttl-lb-001', 'Btn-01-xyz'], attribute: 'centerY' }).edits],
	['center both', main, d => s.addConstraint(d, { kind: 'center', view: 'Ttl-lb-001', axis: 'both' }).edits],
	['ratio', main, d => s.addConstraint(d, { kind: 'ratio', view: 'Stk-01-mno', ratio: '16:9' }).edits],
	['constraint constant', main, d => edit.setConstraint(d, 'Cn1-01-yza', 'constant', 24)],
	['constraint priority and relation', main, d => [...edit.setConstraint(d, 'Cn1-01-yza', 'priority', 750), ...edit.setConstraint(d, 'Cn1-01-yza', 'relation', 'greaterThanOrEqual')]],
	['constraint multiplier', main, d => edit.setConstraint(d, 'Cn1-01-yza', 'multiplier', '2')],
	['constraint inactive', main, d => edit.setConstraint(d, 'Cn1-01-yza', 'isActive', false)],
	['remove constraint', main, d => edit.removeConstraint(d, 'Cn1-01-yza')],
	['remove connection', main, d => edit.removeConnection(d, 'Act-01-ghi')],
	['remove last connection of a view', main, d => edit.removeConnection(d, 'Out-01-zab')],
	['set frame', main, d => edit.setFrame(d, 'Ttl-lb-001', { x: 20, width: 300.5 })],
	['update frames', main, d => updateFrames(d, { 'Ttl-lb-001': { f: [16, 75, 361, 28.5] } }).edits],
	['add runtime attribute', main, d => edit.addRuntime(d, 'Btn-01-xyz', { type: 'number', keyPath: 'layer.cornerRadius', value: 8 })],
	['set initial controller', main, d => edit.setInitial(d, 'Hom-e1-vc1')],
	['new storyboard', newStoryboard(), () => []],
	['new xib', newXib(), () => []],
	['outlet connection', main, d => { const c = cc.connectionElement(d, 'outlet', { source: 'Lb2-01-stu', controller: 'Hom-e1-vc1', name: 'second' }); return cc.addConnectionEdits(d, c.owner, c.spec); }],
	['outlet collection connection', main, d => { const c = cc.connectionElement(d, 'outlet', { source: 'Lb2-01-stu', controller: 'Hom-e1-vc1', name: 'more', collection: true }); return cc.addConnectionEdits(d, c.owner, c.spec); }],
	['action connection', main, d => { const c = cc.connectionElement(d, 'action', { source: 'Btn-01-xyz', controller: 'Hom-e1-vc1', name: 'save' }); return cc.addConnectionEdits(d, c.owner, c.spec); }],
	['action on a view with no connections', main, d => { const c = cc.connectionElement(d, 'action', { source: 'Lb1-01-pqr', controller: 'Hom-e1-vc1', name: 'save' }); return cc.addConnectionEdits(d, c.owner, c.spec); }],
	['new segue', main, d => cc.addSegue(d, { from: 'Hom-e1-vc1', to: 'Det-a1-vc2', kind: 'presentation', identifier: 'present' })],
	['xib: add switch', cell, d => s.addObject(d, 'Xvw-01-abc', 'switch', { x: 100, y: 60 }).edits],
	['xib: delete label', cell, d => s.deleteObject(d, 'Xlb-01-def')],
	['xib: pin', cell, d => s.addConstraint(d, { kind: 'pin', view: 'Xsw-01-ghi', edge: 'bottom', to: 'superview', constant: 12 }).edits],
	['xib: embed in stack', cell, d => s.embed(d, ['Xlb-01-def', 'Xsw-01-ghi'], 'stackView')],
];

test.skipIf(!hasIbtool)('ibtool accepts the result of every structural edit', async () => {
	const failures: string[] = [];
	const one = async ([name, text, make]: (typeof CASES)[number], index: number) => {
		const doc = openDocument(text);
		const out = applyEdits(text, make(doc));
		openDocument(out);
		const ext = /CocoaTouch\.XIB"/.test(text.slice(0, 200)) && !/Storyboard/.test(text.slice(0, 200)) ? 'xib' : 'storyboard';
		const result = await compile(work.write(`s${index}.${ext}`, out), join(work.dir, `s${index}.${ext === 'xib' ? 'nib' : 'storyboardc'}`));
		if (!result.ok || result.issues.some(i => i.severity !== 'notice' && !(name === 'set initial controller' && /unreachable/.test(i.message)))) failures.push(`${name}: ${JSON.stringify(result.issues)} ${result.stderr}`);
	};
	for (let i = 0; i < CASES.length; i += 6) await Promise.all(CASES.slice(i, i + 6).map((c, k) => one(c, i + k)));
	expect(failures).toEqual([]);
}, 180000);

test.skipIf(!hasIbtool)('new constraints compile with opposite margin edges and count two axes only once', async () => {
	let text = main;
	const add = (spec: unknown) => {
		const result = s.addConstraint(openDocument(text), spec);
		text = applyEdits(text, result.edits);
		return result.id;
	};
	const view = s.addObject(openDocument(text), 'Hvw-01-abc', 'view');
	text = applyEdits(text, view.edits);
	const center = add({ kind: 'center', axis: 'both', view: view.id });
	const margin = add({ kind: 'pin', view: view.id, edge: 'trailing', margin: true, to: 'superview', constant: 24 });
	const pin = add({ kind: 'pin', view: view.id, edge: 'top', margin: true, to: 'superview', constant: 24 });
	const input = work.write('Margins.storyboard', text);
	const out = join(work.dir, 'Margins-Edited.storyboard');
	const run = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--write', out, '--compile', join(work.dir, 'Margins.storyboardc'), input]);
	expect(run.code, run.stdout + run.stderr).toBe(0);
	const saved = openDocument(readFileSync(out, 'utf8'));
	expect(saved.constraints.get(pin)).toMatchObject({ firstAttribute: 'top', secondAttribute: 'topMargin' });
	expect(saved.constraints.get(margin)).toMatchObject({ firstAttribute: 'trailingMargin', secondAttribute: 'trailing' });
	expect(saved.constraints.get(center)?.firstAttribute).toBe('centerX');
	expect([...saved.constraints.values()].filter(c => c.first === view.id && c.firstAttribute === 'centerY')).toHaveLength(1);
}, 30000);
