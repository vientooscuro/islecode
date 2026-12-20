import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { applyEdits } from '../lib/xml.js';
import { setVariation, effectiveEntry, effectiveConstraint } from '../lib/variations.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

const width = 'widthClass=regular';
const height = 'heightClass=compact';
const both = 'heightClass=compact-widthClass=regular';
const landscape = { widthClass: 'regular', heightClass: 'compact' };
const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');

async function reopen(ext: 'storyboard' | 'xib', text: string, changes: [string, string, string, unknown][]) {
	for (const [id, key, field, value] of changes) text = applyEdits(text, setVariation(openDocument(text), id, key, field, value));
	const file = work.write('Test.' + ext, text);
	const read = join(work.dir, 'RoundTrip.' + ext);
	const compiled = join(work.dir, ext === 'storyboard' ? 'Test.storyboardc' : 'Test.nib');
	const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--write', read, '--compile', compiled, file]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(existsSync(compiled)).toBe(true);
	expect(readReport(result.stdout).issues).toEqual([]);
	const doc = openDocument(readFileSync(read, 'utf8'));
	for (const [id, key, field, value] of changes) {
		const constraint = doc.constraints.get(id);
		const fields = constraint
			? inspect(doc, constraint.owner.id)!.size!.constraints.find(item => item.id === id)!.variationFields
			: inspect(doc, id)!.variationFields;
		const property = fields.find(f => f.id === field)!;
		const actual = key === 'default' ? property.value : property.overrides.find(item => item.key === key)?.value;
		expect(actual, `${id}[${key}].${field}`).toEqual(value);
	}
	return doc;
}

test.skipIf(!hasIbtool)('ibtool preserves Storyboard view overrides, zero constants and constraint masks', async () => {
	const doc = await reopen('storyboard', fixture('Main.storyboard'), [
		['Ttl-lb-001', width, 'hidden', true],
		['Ttl-lb-001', both, 'hidden', false],
		['Ttl-lb-001', height, 'textColor', { kind: 'system', name: 'systemIndigoColor' }],
		['Ttl-lb-001', both, 'font', { kind: 'system', size: 19 }],
		['Ttl-lb-001', width, 'layoutMargins', { top: 1, leading: 2, bottom: 3, trailing: 4 }],
		['Stk-01-mno', height, 'axis', 'horizontal'],
		['Stk-01-mno', height, 'spacing', 14],
		['Stk-01-mno', height, 'alignment', 'center'],
		['Stk-01-mno', height, 'distribution', 'equalSpacing'],
		['Cn1-01-yza', height, 'constant', 0],
		['Cn1-01-yza', both, 'constant', 12],
		['Cn2-01-bcd', 'default', 'installed', false],
		['Cn2-01-bcd', width, 'installed', true],
	]);
	expect(effectiveConstraint(doc.constraints.get('Cn1-01-yza'), landscape).constant).toBe(12);
	expect(effectiveConstraint(doc.constraints.get('Cn2-01-bcd'), landscape).isActive).toBe(true);
}, 30000);

test.skipIf(!hasIbtool)('ibtool preserves XIB subview membership and per-size-class tint and images', async () => {
	const text = fixture('Cell.xib').replace('</subviews>', `
                <imageView contentMode="scaleAspectFit" fixedFrame="YES" translatesAutoresizingMaskIntoConstraints="NO" id="Pic-ab-xxx">
                    <rect key="frame" x="180" y="12" width="80" height="80"/>
                    <autoresizingMask key="autoresizingMask" flexibleMaxX="YES" flexibleMaxY="YES"/>
                </imageView>
            </subviews>`);
	const doc = await reopen('xib', text, [
		['Pic-ab-xxx', 'default', 'installed', false],
		['Pic-ab-xxx', both, 'installed', true],
		['Pic-ab-xxx', both, 'image', 'Graphic'],
		['Xsw-01-ghi', height, 'onTintColor', { kind: 'system', name: 'systemOrangeColor' }],
		['Xlb-01-def', width, 'preservesSuperviewLayoutMargins', true],
	]);
	expect(effectiveEntry(doc.objects.get('Pic-ab-xxx'), landscape).installed).toBe(true);
	expect(effectiveEntry(doc.objects.get('Pic-ab-xxx'), { widthClass: 'regular', heightClass: 'regular' }).installed).toBe(false);
}, 30000);
