import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addSegue } from '../lib/codeconn';
import { setConnection } from '../lib/connection-fields';
import { openDocument } from '../lib/model';
import { deleteObject } from '../lib/structure';
import { applyEdits } from '../lib/xml';
import { hasIbtool, scratch } from './helpers';

const source = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
function edited() {
	const doc = openDocument(source);
	const text = applyEdits(source, addSegue(doc, { from: 'Hom-e1-vc1', to: 'Det-a1-vc2', kind: 'popover', identifier: 'details' }));
	const next = openDocument(text);
	const link = [...next.connections.values()].find((c: any) => c.identifier === 'details');
	expect(text).toContain('popoverAnchorView="Hvw-01-abc"');
	return applyEdits(text, setConnection(next, link.id, 'popoverAnchor', 'Btn-01-xyz'));
}

test('the anchor is a live reference even when a different object owns the popover', () => {
	const doc = openDocument(edited());
	expect(() => deleteObject(doc, 'Btn-01-xyz')).toThrow(/popover anchor/);
	expect(() => addSegue(doc, { from: 'Btn-01-xyz', to: 'Hom-e1-vc1', kind: 'show' })).toThrow(/another scene/);
	const removed = applyEdits(doc.text, deleteObject(doc, 'Det-a1-vc2'));
	expect(removed).not.toContain('popoverAnchorView');
});

test.skipIf(!hasIbtool)('new controller popovers keep the selected anchor through an Xcode upgrade and compile', () => {
	const work = scratch();
	try {
		const file = work.write('Original.storyboard', edited());
		const output = join(work.dir, 'Rewritten.storyboard');
		execFileSync('/usr/bin/xcrun', ['ibtool', '--upgrade', '--write', output, file], { timeout: 12000 });
		const text = readFileSync(output, 'utf8');
		expect(text).toContain('kind="popoverPresentation"');
		expect(text).toContain('popoverAnchorView="Btn-01-xyz"');
		expect(text).toContain('popoverArrowDirection');
		execFileSync('/usr/bin/xcrun', ['ibtool', '--compile', join(work.dir, 'Out.storyboardc'), output], { timeout: 12000 });
	} finally {
		work.remove();
	}
}, 30000);
