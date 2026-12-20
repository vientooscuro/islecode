import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { parsePlist } from '../lib/plistread.js';
import { setField } from '../lib/props.js';
import { applyEdits } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

const query = work.write('Metrics.plist', `<plist version="1.0"><dict>
	<key>IBUIView</key><array>
		<string>inspectedContentStretch_origin_x</string><string>inspectedContentStretch_origin_y</string>
		<string>inspectedContentStretch_size_width</string><string>inspectedContentStretch_size_height</string>
		<string>simulatedAppContext</string><string>ibInspectedSupportsSimulatedKeyboardType</string>
	</array>
	<key>IBUIViewController</key><array><string>ibInspectedSimulatedKeyboardType</string></array>
</dict></plist>`);

async function roundTrip(name: string, changes: Record<string, Record<string, unknown>>) {
	let text = readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
	for (const [id, fields] of Object.entries(changes)) {
		for (const [key, value] of Object.entries(fields)) {
			const doc = openDocument(text);
			text = applyEdits(text, setField(doc, doc.objects.get(id), key, value));
		}
	}
	const file = work.write(name, text);
	const saved = join(work.dir, 'Saved' + name);
	const compiled = join(work.dir, name.endsWith('.xib') ? 'Cell.nib' : 'Main.storyboardc');
	const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--export', query, '--upgrade', '--write', saved, '--compile', compiled, file]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(existsSync(compiled)).toBeTrue();
	expect(readReport(result.stdout)).toEqual({ issues: [] });
	const doc = openDocument(readFileSync(saved, 'utf8'));
	for (const [id, expected] of Object.entries(changes)) {
		const item = inspect(doc, id)!;
		const fields = [...item.identity, ...item.sections.flatMap(section => section.fields)];
		expect(Object.fromEntries(fields.map(field => [field.id, field.value]))).toMatchObject(expected);
	}
	return parsePlist(result.stdout)['com.apple.ibtool.document.export'];
}

test.skipIf(!hasIbtool)('ibtool reads iOS controller keyboard modes and nested UIView stretch and context', async () => {
	const values = await roundTrip('Main.storyboard', {
		'Nv1-aB-c2d': { simulatedKeyboard: 'on', simulatedSizeMode: 'primary' },
		'Hom-e1-vc1': { simulatedKeyboard: 'off', simulatedSizeMode: 'pageSheet' },
		'Det-a1-vc2': { simulatedSizeMode: 'secondary' },
		'Ttl-lb-001': { simulatedAppContext: 'notificationCenter', contentStretchX: 0.125, contentStretchY: 0.25, contentStretchWidth: 0.5, contentStretchHeight: 0.625 },
	});
	expect(values['Nv1-aB-c2d'].ibInspectedSimulatedKeyboardType).toBe(2);
	expect(values['Hom-e1-vc1'].ibInspectedSimulatedKeyboardType).toBe(1);
	expect(values['Det-a1-vc2'].ibInspectedSimulatedKeyboardType).toBe(0);
	expect(values['Ttl-lb-001']).toMatchObject({
		inspectedContentStretch_origin_x: 0.125, inspectedContentStretch_origin_y: 0.25,
		inspectedContentStretch_size_width: 0.5, inspectedContentStretch_size_height: 0.625, simulatedAppContext: 1,
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool keeps sheet and bar metrics on a top-level XIB view', async () => {
	const values = await roundTrip('Cell.xib', {
		'Xvw-01-abc': { simulatedSizeMode: 'formSheet', simulatedTopBar: 'navigationBar', simulatedBottomBar: 'tabBar', contentStretchWidth: 0.75 },
	});
	expect(values['Xvw-01-abc']).toMatchObject({
		inspectedContentStretch_origin_x: 0, inspectedContentStretch_origin_y: 0, inspectedContentStretch_size_width: 0.75,
		inspectedContentStretch_size_height: 1, ibInspectedSupportsSimulatedKeyboardType: false,
	});
}, 30000);
