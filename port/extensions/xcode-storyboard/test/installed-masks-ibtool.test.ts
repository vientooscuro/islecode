import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { openDocument } from '../lib/model.js';
import { applyEdits } from '../lib/xml.js';
import { effectiveEntry, setVariation } from '../lib/variations.js';
import { addObject, duplicate, embed, moveTo, removeConstraint } from '../lib/structure.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());
const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const width = 'widthClass=regular';
function mask(text: string, id: string) {
	text = applyEdits(text, setVariation(openDocument(text), id, 'default', 'installed', false));
	return applyEdits(text, setVariation(openDocument(text), id, width, 'installed', true));
}

async function reopen(ext: 'storyboard' | 'xib', text: string, ids: string[]) {
	const file = work.write('Test.' + ext, text);
	const output = join(work.dir, 'Saved.' + ext);
	const compiled = join(work.dir, ext === 'storyboard' ? 'Test.storyboardc' : 'Test.nib');
	const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--write', output, '--compile', compiled, file]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(existsSync(compiled)).toBeTrue();
	expect(readReport(result.stdout)).toEqual({ issues: [] });
	const doc = openDocument(readFileSync(output, 'utf8'));
	for (const id of ids) {
		const view = doc.objects.get(id);
		expect(effectiveEntry(view, {}).installed).toBeFalse();
		expect(effectiveEntry(view, { widthClass: 'regular' }).installed).toBeTrue();
	}
	return doc;
}

test.skipIf(!hasIbtool)('ibtool keeps both masks after duplicating and embedding Storyboard subviews', async () => {
	let text = fixture('Main.storyboard');
	const { id, edits } = addObject(openDocument(text), 'Hvw-01-abc', 'label', { x: 34, y: 323 });
	text = mask(applyEdits(text, edits), id);
	const original = openDocument(text);
	text = applyEdits(text, duplicate(original, id));
	const next = openDocument(text);
	const copy = [...next.objects.keys()].find(key => !original.objects.has(key))!;
	text = applyEdits(text, embed(next, [id, copy], 'stackView'));
	const saved = await reopen('storyboard', text, [id, copy]);
	expect(saved.objects.get(id)?.parent?.tag).toBe('stackView');
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens a moved XIB subview after deleting a masked constraint', async () => {
	let text = fixture('Cell.xib').replace('<constraints>', '<constraints><constraint firstItem="Xlb-01-def" firstAttribute="width" constant="288" id="Old-aa-001"/>');
	text = mask(text, 'Old-aa-001');
	text = applyEdits(text, removeConstraint(openDocument(text), 'Old-aa-001'));
	const parent = addObject(openDocument(text), 'Xvw-01-abc', 'view');
	text = applyEdits(text, parent.edits);
	const item = addObject(openDocument(text), 'Xvw-01-abc', 'label');
	text = mask(applyEdits(text, item.edits), item.id);
	text = applyEdits(text, moveTo(openDocument(text), item.id, parent.id));
	const saved = await reopen('xib', text, [item.id]);
	expect(saved.objects.get(item.id)?.parent?.id).toBe(parent.id);
	expect(saved.text).not.toContain('Old-aa-001');
}, 30000);
