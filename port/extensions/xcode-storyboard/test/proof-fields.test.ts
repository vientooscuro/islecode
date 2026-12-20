import { afterAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile } from '../lib/ibtool.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { applyEdits } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());
const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');

// One edit of each field type and each way an element can hold it: ibtool must accept every result.
const CASES: [string, string, unknown][] = [
	['Ttl-lb-001', 'text', 'Changed & "quoted" <text>'],
	['Ttl-lb-001', 'textAlignment', 'center'],
	['Ttl-lb-001', 'numberOfLines', 0],
	['Ttl-lb-001', 'lineBreakMode', 'wordWrap'],
	['Ttl-lb-001', 'autoshrink', 'minimumScale'],
	['Ttl-lb-001', 'alpha', 0.5],
	['Ttl-lb-001', 'hidden', true],
	['Ttl-lb-001', 'tag', 7],
	['Ttl-lb-001', 'userLabel', 'Heading'],
	['Ttl-lb-001', 'textColor', { kind: 'system', name: 'systemRedColor' }],
	['Ttl-lb-001', 'textColor', { kind: 'rgb', r: 0.2, g: 0.4, b: 0.6, a: 0.8 }],
	['Ttl-lb-001', 'textColor', { kind: 'default' }],
	['Ttl-lb-001', 'backgroundColor', { kind: 'system', name: 'systemYellowColor' }],
	['Ttl-lb-001', 'backgroundColor', { kind: 'gray', w: 0.5, a: 1 }],
	['Ttl-lb-001', 'font', { kind: 'boldSystem', size: 22 }],
	['Ttl-lb-001', 'font', { kind: 'style', style: 'UICTFontTextStyleHeadline' }],
	['Ttl-lb-001', 'font', { kind: 'custom', name: 'Helvetica-Bold', size: 14 }],
	['Ttl-lb-001', 'accessibilityLabel', 'Heading'],
	['Ttl-lb-001', 'accessibilityIdentifier', 'heading'],
	['Ttl-lb-001', 'restorationIdentifier', 'title'],
	['Ttl-lb-001', 'customClass', 'TitleLabel'],
	['Lb1-01-pqr', 'text', ''],
	['Btn-01-xyz', 'title', 'Next'],
	['Btn-01-xyz', 'titleColor', { kind: 'system', name: 'systemGreenColor' }],
	['Btn-01-xyz', 'configurationStyle', 'tinted'],
	['Btn-01-xyz', 'configurationSubtitle', 'Sub'],
	['Btn-01-xyz', 'configurationCorner', 'capsule'],
	['Btn-01-xyz', 'buttonType', 'custom'],
	['Btn-01-xyz', 'enabled', false],
	['Btn-01-xyz', 'horizontalHuggingPriority', 700],
	['Btn-01-xyz', 'verticalCompressionResistancePriority', 800],
	['Btn-01-xyz', 'layoutMargins', { top: 8, leading: 16, bottom: 8, trailing: 16 }],
	['Btn-01-xyz', 'insetsLayoutMarginsFromSafeArea', false],
	['Stk-01-mno', 'axis', 'horizontal'],
	['Stk-01-mno', 'spacing', 12],
	['Stk-01-mno', 'distribution', 'fillEqually'],
	['Stk-01-mno', 'alignment', 'center'],
	['Hom-e1-vc1', 'title', 'Home Title'],
	['Hom-e1-vc1', 'storyboardIdentifier', 'Other'],
	['Hom-e1-vc1', 'modalPresentationStyle', 'fullScreen'],
	['Hom-e1-vc1', 'hidesBottomBarWhenPushed', true],
	['Hom-e1-vc1', 'customModule', 'Other'],
	['Tbl-01-jkl', 'style', 'grouped'],
	['Tbl-01-jkl', 'separatorStyle', 'none'],
	['Tbl-01-jkl', 'allowsSelection', false],
	['Cel-01-pqr', 'reuseIdentifier', 'Other'],
	['Cel-01-pqr', 'accessoryType', 'disclosureIndicator'],
	['Nvi-01-wxy', 'title', 'New Title'],
	['Nvi-01-wxy', 'prompt', 'Prompt'],
];

test.skipIf(!hasIbtool)('ibtool accepts every field edit with no error and no warning', async () => {
	const doc = openDocument(text);
	const failures: string[] = [];
	const runOne = async ([id, field, value]: (typeof CASES)[number], index: number) => {
		const edits = setField(doc, doc.objects.get(id), field, value);
		const out = applyEdits(text, edits);
		openDocument(out);
		const result = await compile(work.write(`c${index}.storyboard`, out), join(work.dir, `c${index}.storyboardc`));
		if (!result.ok || result.issues.length > 0) failures.push(`${id}.${field}=${JSON.stringify(value)}: ${JSON.stringify(result.issues)}${result.stderr}`);
	};
	for (let i = 0; i < CASES.length; i += 6) await Promise.all(CASES.slice(i, i + 6).map((c, k) => runOne(c, i + k)));
	expect(failures).toEqual([]);
}, 120000);
