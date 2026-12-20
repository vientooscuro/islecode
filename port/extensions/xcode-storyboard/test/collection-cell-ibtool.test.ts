import { afterAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { cellSpec } from '../lib/library.js';
import { brokenConnections, openDocument } from '../lib/model.js';
import { parsePlist } from '../lib/plistread.js';
import { setField } from '../lib/props.js';
import { idFactory, insertSpec } from '../lib/scenes.js';
import { addObject, addScene } from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';
import { applyEdits, attr, child } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

test.skipIf(!hasIbtool)('ibtool distinguishes automatic, custom and default cells and reopens their content view children', async () => {
	const query = work.write('Cells.plist', '<plist version="1.0"><dict><key>IBUICollectionViewCell</key><array>' +
		'<string>ibInspectedSizeMode</string><string>ibInspectedUsesContentView</string><string>ibInspectedShowContentViewOption</string>' +
		'<string>ibInspectedCustomSize</string></array></dict></plist>');
	for (const xib of [false, true]) {
		let doc = openDocument(xib ? newXib() : newStoryboard());
		const update = op => {
			doc = openDocument(applyEdits(doc.text, op.edits));
			return op.id;
		};
		const edit = (id: string, key: string, value: unknown) => update({ edits: setField(doc, doc.objects.get(id)!, key, value) });
		const owner = xib ? undefined : update(addScene(doc, 'collectionViewController'));
		const grid = doc.objects.get(owner)?.children.find(item => item.tag === 'collectionView');
		const cell = () => {
			if (grid) return update(addObject(doc, grid.id, 'collectionViewCell'));
			const next = idFactory(doc);
			const id = next();
			const spec = cellSpec('collectionViewCell', id, next, 'Reusable', 80);
			return update({ id, edits: insertSpec(doc, child(doc.root, 'objects'), spec) });
		};
		const automatic = cell();
		const label = update(addObject(doc, automatic, 'label'));
		edit(automatic, 'customSizeMode', 'automatic');
		const holder = doc.objects.get(label)!.parent.id;
		edit(holder, 'userLabel', 'Content');
		edit(holder, 'useSafeAreaLayoutGuide', true);
		const button = update(addObject(doc, holder, 'button'));
		let custom, old, plain;
		if (grid) {
			custom = cell();
			edit(custom, 'customSizeWidth', 154);
			edit(custom, 'usesContentView', true);
			old = cell();
			edit(old, 'customSizeMode', 'automatic');
			edit(old, 'customSizeMode', 'custom');
			edit(old, 'usesContentView', false);
			plain = cell();
			edit(plain, 'customSizeMode', 'automatic');
			edit(plain, 'customSizeMode', 'default');
		}
		const source = work.write('Cells.' + doc.kind, doc.text);
		const written = join(work.dir, 'Saved.' + doc.kind);
		const compile = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--write', written,
			'--compile', join(work.dir, xib ? 'Cells.nib' : 'Cells.storyboardc'), source]);
		expect(compile.code, compile.stdout + compile.stderr).toBe(0);
		expect(readReport(compile.stdout).issues).toEqual([]);
		const saved = openDocument(readFileSync(written, 'utf8'));
		expect(saved.objects.get(label)?.parent.id).toBe(holder);
		expect(saved.objects.get(button)?.parent.id).toBe(holder);
		expect(attr(saved.objects.get(holder)!.el, 'userLabel')).toBe('Content');
		expect(attr(child(saved.objects.get(holder)!.el, 'viewLayoutGuide'), 'key')).toBe('safeArea');
		expect(brokenConnections(saved)).toEqual([]);
		expect(saved.duplicates).toBeUndefined();
		const result = await capture('xcrun', ['ibtool', '--export', query, written]);
		expect(result.code, result.stdout + result.stderr).toBe(0);
		const values = parsePlist(result.stdout)['com.apple.ibtool.document.export'];
		const check = (id: string, mode: number, content: boolean) => {
			const ours = inspect(saved, id)!.sections.flatMap(s => s.fields);
			expect(ours.find(f => f.id === 'customSizeMode')?.value).toBe(['default', 'custom', 'automatic'][mode]);
			expect(values[id]).toMatchObject({
				ibInspectedSizeMode: mode, ibInspectedUsesContentView: content, ibInspectedShowContentViewOption: mode === 1,
			});
		};
		check(automatic, 2, true);
		if (grid) {
			check(custom, 1, true);
			expect(values[custom].ibInspectedCustomSize).toBe('{154, 80}');
			check(old, 1, false);
			check(plain, 0, false);
		}
	}
}, 30000);
