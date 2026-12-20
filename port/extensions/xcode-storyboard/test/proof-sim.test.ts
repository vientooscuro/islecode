import { afterAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as edit from '../lib/edit.js';
import { updateFrames } from '../lib/frames.js';
import { openDocument, frameOf } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { renderBatch } from '../lib/renderhost.js';
import * as simulator from '../lib/simulator.js';
import * as s from '../lib/structure.js';
import { applyEdits } from '../lib/xml.js';
import { scratch, warmUp } from './helpers';

// Real proof on a simulator of our own: heavy, so it runs only when asked: RSCODE_SIM_PROOF=1 (through sim-slot), and RSCODE_STORYBOARD_SIM_NAME names the device.
const enabled = process.env.RSCODE_SIM_PROOF === '1';
warmUp();
const work = scratch();
afterAll(() => work.remove());
const dir = join(import.meta.dir, 'fixtures');
const main = readFileSync(join(dir, 'Main.storyboard'), 'utf8');
const cell = readFileSync(join(dir, 'Cell.xib'), 'utf8');

type Probe = { f: number[]; a: number[]; class: string; p: Record<string, any> };
type Case = { name: string; text: string; scene: string; id: string; check: (probe: Probe, all: Record<string, Probe>) => void };
const field = (text: string, id: string, f: string, value: unknown) => { const d = openDocument(text); return applyEdits(text, setField(d, d.objects.get(id), f, value)); };
const through = (text: string, make: (d: any) => any[]) => applyEdits(text, make(openDocument(text)));
const near = (a: number, b: number, eps = 0.5) => expect(Math.abs(a - b)).toBeLessThanOrEqual(eps);
const HOME = 'Hsc-02-def';

const cases: Case[] = [
	{ name: 'baseline', text: main, scene: HOME, id: 'Ttl-lb-001', check: p => { expect(p.class).toBe('UILabel'); expect(p.p.text).toBe('Hello, Storyboard'); near(p.f[0], 16); near(p.f[1], 75); } },
	{ name: 'text', text: field(main, 'Ttl-lb-001', 'text', 'Changed & "quoted"'), scene: HOME, id: 'Ttl-lb-001', check: p => expect(p.p.text).toBe('Changed & "quoted"') },
	{ name: 'alpha', text: field(main, 'Ttl-lb-001', 'alpha', 0.5), scene: HOME, id: 'Ttl-lb-001', check: p => near(p.p.alpha, 0.5, 0.01) },
	{ name: 'hidden', text: field(main, 'Ttl-lb-001', 'hidden', true), scene: HOME, id: 'Ttl-lb-001', check: p => expect(p.p.hidden).toBe(true) },
	{ name: 'tag', text: field(main, 'Ttl-lb-001', 'tag', 7), scene: HOME, id: 'Ttl-lb-001', check: p => expect(p.p.tag).toBe(7) },
	{ name: 'alignment', text: field(main, 'Ttl-lb-001', 'textAlignment', 'center'), scene: HOME, id: 'Ttl-lb-001', check: p => expect(p.p.align).toBe(1) },
	{ name: 'lines', text: field(main, 'Ttl-lb-001', 'numberOfLines', 3), scene: HOME, id: 'Ttl-lb-001', check: p => expect(p.p.lines).toBe(3) },
	{ name: 'font', text: field(main, 'Ttl-lb-001', 'font', { kind: 'boldSystem', size: 22 }), scene: HOME, id: 'Ttl-lb-001', check: p => { near(p.p.fontSize, 22, 0.01); expect(p.p.fontName).toMatch(/bold/i); } },
	{ name: 'text color', text: field(main, 'Ttl-lb-001', 'textColor', { kind: 'rgb', r: 1, g: 0, b: 0, a: 1 }), scene: HOME, id: 'Ttl-lb-001', check: p => { near(p.p.textColor[0], 1, 0.02); near(p.p.textColor[1], 0, 0.02); } },
	{ name: 'system color', text: field(main, 'Ttl-lb-001', 'textColor', { kind: 'system', name: 'systemRedColor' }), scene: HOME, id: 'Ttl-lb-001', check: p => { near(p.p.textColor[0], 1, 0.02); near(p.p.textColor[1], 59 / 255, 0.03); } },
	{ name: 'background', text: field(main, 'Ttl-lb-001', 'backgroundColor', { kind: 'gray', w: 0.5, a: 1 }), scene: HOME, id: 'Ttl-lb-001', check: p => near(p.p.bg[0], 0.5, 0.02) },
	{ name: 'accessibility label', text: field(main, 'Ttl-lb-001', 'accessibilityLabel', 'Heading'), scene: HOME, id: 'Ttl-lb-001', check: p => expect(p.p.accLabel).toBe('Heading') },
	{ name: 'stack axis and spacing', text: field(field(main, 'Stk-01-mno', 'axis', 'horizontal'), 'Stk-01-mno', 'spacing', 12), scene: HOME, id: 'Stk-01-mno', check: p => { expect(p.p.axis).toBe(0); near(p.p.spacing, 12, 0.01); } },
	{ name: 'button title', text: field(main, 'Btn-01-xyz', 'configurationTitle', 'Next'), scene: HOME, id: 'Btn-01-xyz', check: p => expect(p.p.title).toBe('Next') },
	{ name: 'button disabled', text: field(main, 'Btn-01-xyz', 'enabled', false), scene: HOME, id: 'Btn-01-xyz', check: p => expect(p.p.enabled).toBe(false) },
	{ name: 'table style', text: field(main, 'Tbl-01-jkl', 'style', 'grouped'), scene: 'Dsc-03-ghi', id: 'Tbl-01-jkl', check: p => expect(p.p.style).toBe(1) },
	{ name: 'constraint constant', text: through(main, d => edit.setConstraint(d, 'Cn1-01-yza', 'constant', 40)), scene: HOME, id: 'Ttl-lb-001', check: p => near(p.f[1], 59 + 40) },
	{ name: 'constraint removed (frame falls back)', text: through(main, d => edit.removeConstraint(d, 'Cn1-01-yza')), scene: HOME, id: 'Ttl-lb-001', check: (p, all) => expect(all['Ttl-lb-001'].class).toBe('UILabel') },
	{ name: 'size constraint', text: through(main, d => s.addConstraint(d, { kind: 'size', view: 'Btn-01-xyz', attribute: 'height', constant: 60 }).edits), scene: HOME, id: 'Btn-01-xyz', check: p => near(p.f[3], 60) },
	{ name: 'pin constant via center', text: through(main, d => s.addConstraint(d, { kind: 'size', view: 'Btn-01-xyz', attribute: 'width', constant: 200 }).edits), scene: HOME, id: 'Btn-01-xyz', check: p => near(p.f[2], 200) },
	{ name: 'added label (fixed frame)', text: (() => { const d = openDocument(main); const r = s.addObject(d, 'Hvw-01-abc', 'label', { x: 30, y: 400 }); (globalThis as any).addedLabel = r.id; return applyEdits(main, r.edits); })(), scene: HOME, id: '*addedLabel', check: p => { expect(p.class).toBe('UILabel'); near(p.f[0], 30); near(p.f[1], 400); near(p.f[2], 42); near(p.f[3], 21); expect(p.p.text).toBe('Label'); } },
	{ name: 'embed in stack', text: through(main, d => s.embed(d, ['Ttl-lb-001', 'Btn-01-xyz'], 'stackView')), scene: HOME, id: 'Btn-01-xyz', check: (p, all) => { const stacks = Object.values(all).filter(x => x.class === 'UIStackView'); expect(stacks.length).toBe(2); } },
	{ name: 'duplicate', text: through(main, d => s.duplicate(d, 'Btn-01-xyz')), scene: HOME, id: 'Btn-01-xyz', check: (p, all) => expect(Object.values(all).filter(x => x.class === 'UIButton').length).toBe(2) },
	{ name: 'delete', text: through(main, d => s.deleteObject(d, 'Btn-01-xyz')), scene: HOME, id: 'Ttl-lb-001', check: (p, all) => expect(all['Btn-01-xyz']).toBeUndefined() },
	{ name: 'xib baseline', text: cell, scene: 'xib', id: 'Xlb-01-def', check: p => { expect(p.class).toBe('UILabel'); near(p.f[0], 16); near(p.f[1], 16); } },
	{ name: 'xib switch off', text: field(cell, 'Xsw-01-ghi', 'on', false), scene: 'xib', id: 'Xsw-01-ghi', check: p => expect(p.p.on).toBe(false) },
	{ name: 'xib added switch', text: (() => { const d = openDocument(cell); const r = s.addObject(d, 'Xvw-01-abc', 'switch', { x: 100, y: 60 }); (globalThis as any).addedSwitch = r.id; return applyEdits(cell, r.edits); })(), scene: 'xib', id: '*addedSwitch', check: p => { expect(p.class).toBe('UISwitch'); near(p.f[0], 100); near(p.f[1], 60); } },
];

test.skipIf(!enabled)('a simulator instantiates every edited document: class, frame and the changed property', async () => {
	const t0 = Date.now();
	const { results, udid } = await renderBatch({ docs: cases.map(c => ({ key: c.name, text: c.text, fileName: 'Doc.storyboard' })), root: join(work.dir, 'root'), simName: process.env.RSCODE_STORYBOARD_SIM_NAME });
	try {
		const failures: string[] = [];
		for (const c of cases) {
			const result = results[c.name];
			try {
				expect(result.error, 'render error').toBeUndefined();
				const scene = result.scenes[c.scene];
				expect(scene?.error, 'scene error').toBeUndefined();
				const id = c.id.startsWith('*') ? (globalThis as any)[c.id.slice(1)] : c.id;
				const all = scene.frames as Record<string, Probe>;
				c.check(all[id], all);
			} catch (error) {
				failures.push(`${c.name}: ${(error as Error).message}`);
			}
		}
		console.log(`rendered ${cases.length} documents in ${Date.now() - t0} ms`);
		expect(failures).toEqual([]);
	} finally {
		if (udid) await simulator.shutdown(udid);
	}
}, 900000);

test.skipIf(!enabled)('Update Frames: the frames in the document equal those of the simulator within half a point', async () => {
	const first = await renderBatch({ docs: [{ key: 'a', text: main, fileName: 'Main.storyboard' }], root: join(work.dir, 'root2'), simName: process.env.RSCODE_STORYBOARD_SIM_NAME });
	try {
		const doc = openDocument(main);
		let updated = main;
		let changed = 0;
		for (const [sceneId, scene] of Object.entries(first.results.a.scenes) as [string, any][]) {
			const own: Record<string, any> = {};
			for (const [id, report] of Object.entries(scene.frames)) if (doc.objects.get(id)?.scene?.id === sceneId) own[id] = report;
			const result = updateFrames(openDocument(updated), own);
			updated = applyEdits(updated, result.edits);
			changed += result.changed.length;
		}
		expect(changed).toBeGreaterThan(0);
		const second = await renderBatch({ docs: [{ key: 'b', text: updated, fileName: 'Main.storyboard' }], root: join(work.dir, 'root3'), simName: process.env.RSCODE_STORYBOARD_SIM_NAME });
		const after = openDocument(updated);
		let compared = 0;
		for (const [sceneId, scene] of Object.entries(second.results.b.scenes) as [string, any][]) {
			for (const [id, report] of Object.entries(scene.frames) as [string, any][]) {
				const entry = after.objects.get(id);
				if (!entry || entry.scene?.id !== sceneId) continue;
				const frame = frameOf(entry.el);
				if (!frame) continue;
				[frame.x, frame.y, frame.width, frame.height].forEach((value, i) => near(value, report.f[i]));
				compared++;
			}
		}
		console.log(`compared ${compared} frames`);
		expect(compared).toBeGreaterThan(5);
	} finally {
		if (first.udid) await simulator.shutdown(first.udid);
	}
}, 900000);

test.skipIf(!enabled)('UIKit uses the edited freeform bounds and rich text without stretching ordinary scenes or nibs', async () => {
	const controller = 'Hom-e1-vc1', label = 'Ttl-lb-001';
	const sized = field(field(field(main, controller, 'simulatedSizeMode', 'freeform'), controller, 'freeformSizeWidth', 334), controller, 'freeformSizeHeight', 510);
	const typography = field(sized, label, 'font', { kind: 'system', size: 22 });
	const text = field(field(typography, label, 'textFormat', 'attributed'), label, 'textRun0Text', 'Check & Compare');
	const multiple = cell.replace('</objects>', `<viewController id="Acc-01-vcl" userLabel="Account" keyboardType="on">
            <view key="view" id="Acc-01-main">
                <rect key="frame" x="0" y="0" width="320" height="560"/>
                <subviews>
                    <label opaque="NO" text="Account" id="Acc-01-lab">
                        <rect key="frame" x="24" y="76" width="210" height="24"/>
                        <fontDescription key="fontDescription" type="boldSystem" pointSize="24"/>
                    </label>
                </subviews>
            </view>
            <simulatedNavigationBarMetrics key="simulatedTopBarMetrics"/>
        </viewController>
        <window id="Win-01-res" resizesToFullScreen="NO" userLabel="Result">
            <rect key="frame" x="0" y="0" width="320" height="200"/>
            <subviews>
                <label text="Result" id="Win-01-lab"><rect key="frame" x="24" y="20" width="160" height="26"/></label>
            </subviews>
        </window>
    </objects>`);
	const batch = await renderBatch({ docs: [
		{ key: 'custom', text, fileName: 'Freeform.storyboard' },
		{ key: 'device', text: main, fileName: 'Main.storyboard' },
		{ key: 'nib', text: cell, fileName: 'Cell.xib' },
		{ key: 'multiple', text: multiple, fileName: 'Views.xib' },
	], only: [HOME, 'xib', 'xib-Acc-01-vcl', 'xib-Win-01-res', 'xib-Xvw-01-abc'], root: join(work.dir, 'sizes'), simName: process.env.RSCODE_STORYBOARD_SIM_NAME });
	try {
		const { custom, device, nib } = batch.results;
		expect(custom.error).toBeUndefined();
		const scene = custom.scenes[HOME];
		expect(scene.error).toBeUndefined();
		expect(scene.size).toEqual([334, 510]);
		expect(scene.frames[label].p.text).toBe('Check & Compare');
		near(scene.frames[label].f[2], 334 - 32);
		expect(device.scenes[HOME].size).toEqual([393, 852]);
		const frame = frameOf(openDocument(cell).objects.get('Xvw-01-abc').el)!;
		expect(nib.scenes.xib.size).toEqual([frame.width, frame.height]);
		const views = batch.results.multiple;
		expect(views.error).toBeUndefined();
		expect(views.scenes['xib-Xvw-01-abc'].size).toEqual([320, 120]);
		expect(views.scenes['xib-Acc-01-vcl'].size).toEqual([320, 560]);
		expect(views.scenes['xib-Acc-01-vcl'].frames['Acc-01-lab'].p.text).toBe('Account');
		expect(views.scenes['xib-Win-01-res'].size).toEqual([320, 200]);
		expect(views.scenes['xib-Win-01-res'].frames['Win-01-lab'].p.text).toBe('Result');
		expect(views.scenes['xib-Xvw-01-abc'].frames['Acc-01-lab']).toBeUndefined();
	} finally {
		if (batch.udid) await simulator.shutdown(batch.udid);
	}
}, 180000);
