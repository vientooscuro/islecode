import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { updateFrames } from '../lib/frames.js';
import { frameOf, openDocument } from '../lib/model.js';
import { applyEdits } from '../lib/xml.js';

const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const doc = openDocument(text);

test('writes only the frames that differ, and the result reads back as reported', () => {
	const { edits, changed } = updateFrames(doc, {
		'Ttl-lb-001': { f: [16, 75, 361, 28.666666666666668] },
		'Btn-01-xyz': { f: [147, 168, 99, 35] },
		'Zzz-zz-zzz': { f: [1, 2, 3, 4] },
		'Lb1-01-pqr': { f: [0, 0, 'x', 21] },
	});
	expect(changed).toEqual(['Ttl-lb-001']);
	const out = openDocument(applyEdits(text, edits));
	expect(frameOf(out.objects.get('Ttl-lb-001').el)).toMatchObject({ x: 16, y: 75, width: 361, height: 28.666666666666668 });
	expect(frameOf(out.objects.get('Btn-01-xyz').el)).toMatchObject({ x: 147, y: 168 });
});
