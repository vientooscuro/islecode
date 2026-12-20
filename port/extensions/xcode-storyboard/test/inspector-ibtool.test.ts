import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject } from '../lib/structure.js';
import { applyEdits } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

// A compile alone misses attributes that Interface Builder silently ignores. Reopen its own serialization too.
async function roundTrip(ext: 'storyboard' | 'xib', text: string, changes: Record<string, Record<string, unknown>>) {
	for (const [id, values] of Object.entries(changes)) {
		for (const [key, value] of Object.entries(values)) {
			const doc = openDocument(text);
			text = applyEdits(text, setField(doc, doc.objects.get(id), key, value));
		}
	}
	const file = work.write('Test.' + ext, text);
	const written = join(work.dir, 'Reopened.' + ext);
	const compiled = join(work.dir, ext === 'storyboard' ? 'Test.storyboardc' : 'Test.nib');
	const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--write', written, '--compile', compiled, file]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(existsSync(compiled)).toBe(true);
	expect(readReport(result.stdout).issues).toEqual([]);
	const doc = openDocument(readFileSync(written, 'utf8'));
	for (const [id, values] of Object.entries(changes)) {
		const data = inspect(doc, id)!;
		const fields = [...data.identity, ...data.sections.flatMap(section => section.fields), ...(data.size?.fields ?? [])];
		for (const [key, value] of Object.entries(values)) {
			expect(fields.find(field => field.id === key)?.value, `${id}.${key}`).toEqual(value);
		}
	}
}

test.skipIf(!hasIbtool)('ibtool reopens the edited button states, traits, bars, controller and nested cells', async () => {
	const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
	await roundTrip('storyboard', text, {
		'Btn-01-xyz': {
			disabledTitle: 'Not Available', highlightedTitle: 'Go Now', selectedTitle: 'Active', focusedTitle: 'Ready',
			disabledTitleColor: { kind: 'system', name: 'systemOrangeColor' },
			configurationImagePadding: 6, configurationTitlePadding: 4, configurationTitleAlignment: 'leading',
			configurationBaseBackground: { kind: 'system', name: 'systemIndigoColor' },
			configurationActivityIndicator: true,
		},
		'Ttl-lb-001': {
			accessibilityElement: 'YES', accessibilityLabel: 'Title', traitHeader: true, traitStaticText: true,
			shadowOffsetX: 3, shadowOffsetY: 2, adjustsFontForContentSizeCategory: true, semanticContentAttribute: 'forceRightToLeft',
		},
		'Nbr-01-xyz': { largeTitles: true, translucent: false },
		'Nv1-aB-c2d': { hidesBarsOnTap: true, title: 'Main' },
		'Hom-e1-vc1': { definesPresentationContext: true, extendedLayoutIncludesOpaqueBars: true, extendBottom: false },
		'Det-a1-vc2': { clearsSelectionOnViewWillAppear: false },
		'Tbl-01-jkl': { allowsSelectionDuringEditing: true, estimatedSectionFooterHeight: 22, directionalLockEnabled: true },
		'Cel-01-pqr': { editingAccessoryType: 'checkmark', showsReorderControl: true },
	});
}, 30000);

test.skipIf(!hasIbtool)('ibtool reopens segment changes, text input traits, date, stepper, search and scroll settings in a XIB', async () => {
	let text = readFileSync(join(import.meta.dir, 'fixtures/Cell.xib'), 'utf8');
	const add = (kind: string) => {
		const result = addObject(openDocument(text), 'Xvw-01-abc', kind);
		text = applyEdits(text, result.edits);
		return result.id;
	};
	const segmented = add('segmentedControl');
	const input = add('textField');
	const scroll = add('scrollView');
	const textView = add('textView');
	const controls = ['stepper', 'datePicker', 'searchBar'].map((tag, index) => `
                <${tag} fixedFrame="YES" translatesAutoresizingMaskIntoConstraints="NO" id="Ex${index}-ab-xyz">
                    <rect key="frame" x="10" y="5" width="180" height="44"/>
                    <autoresizingMask key="autoresizingMask" flexibleMaxX="YES" flexibleMaxY="YES"/>
                </${tag}>`);
	text = text.replace('</subviews>', controls.join('') + '\n            </subviews>');
	await roundTrip('xib', text, {
		[segmented]: { segmentCount: 3, segment0Title: 'Wide', segment0Width: 40, segment0OffsetY: 2, segment1Enabled: false, segment2Title: 'Third', selectedSegmentIndex: 2 },
		[input]: { spellCheckingType: 'no', enablesReturnKeyAutomatically: true, secureTextEntry: true, smartQuotesType: 'no', returnKeyType: 'done' },
		[textView]: { text: 'Quoted & multiline\ntext', editable: false, detectLink: true, allowsEditingTextAttributes: true, smartDashesType: 'no' },
		[scroll]: { alwaysBounceHorizontal: true, indicatorStyle: 'white', scrollIndicatorInsets: { top: 5, leading: 2, bottom: 4, trailing: 9 } },
		'Ex0-ab-xyz': { value: 20, minimumValue: 1, maximumValue: 50, stepValue: 2, autorepeat: false, wraps: true },
		'Ex1-ab-xyz': { datePickerMode: 'dateAndTime', style: 'compact', date: '2026-01-01T00:00:00Z', minuteInterval: 15 },
		'Ex2-ab-xyz': { searchBarStyle: 'minimal', showsScopeBar: true, scopeButtonTitles: 'Current\nArchived', selectedScopeButtonIndex: 1 },
		'Xsw-01-ghi': { enabled: false, title: 'Notify' },
	});
}, 30000);
