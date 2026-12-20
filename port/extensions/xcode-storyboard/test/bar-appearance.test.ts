import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject } from '../lib/structure.js';
import { newStoryboard } from '../lib/templates.js';
import { applyEdits } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

const blue = { kind: 'rgb', r: 0.25, g: 0.5, b: 1, a: 1, space: 'sRGB' };
type Selection = { mode?: string; part?: string; state?: string };

function bar(tag: string) {
	const initial = openDocument(newStoryboard());
	const { id, edits } = addObject(initial, initial.initialViewController!, tag);
	let text = applyEdits(initial.text, edits);
	const data = (selection?: Selection) => inspect(openDocument(text), id, undefined, undefined, selection)!;
	const fields = (selection?: Selection) => data(selection).sections.flatMap(section => section.fields);
	return {
		id, text: () => text, data, fields,
		value: (key: string, selection?: Selection) => fields(selection).find(field => field.id === key)?.value,
		change(key: string, value: unknown) {
			const doc = openDocument(text);
			const changes = setField(doc, doc.objects.get(id), key, value);
			text = applyEdits(text, changes);
			return changes;
		},
	};
}

test('navigation title position is independent of title shadows and of other appearances', () => {
	const nav = bar('navigationBar');
	nav.change('standardAppearanceTitleShadowY', 4);
	nav.change('standardAppearanceTitleOffsetX', -3);
	nav.change('standardAppearanceTitleOffsetY', 2);
	expect(nav.value('standardAppearanceTitleShadowY')).toBe(4);
	expect(nav.value('standardAppearanceTitleOffsetX')).toBe(-3);
	expect(nav.value('standardAppearanceTitleOffsetY')).toBe(2);
	expect(nav.value('scrollEdgeAppearanceTitleOffsetX')).toBe(0);
	expect(nav.change('standardAppearanceTitleOffsetX', -3)).toEqual([]);
	nav.change('standardAppearanceTitleOffsetMode', 'default');
	expect(nav.text()).not.toContain('titlePositionAdjustment');
	expect(nav.value('standardAppearanceTitleShadowY')).toBe(4);
	nav.change('standardAppearanceTitleOffsetMode', 'custom');
	expect(nav.value('standardAppearanceTitleOffsetX')).toBe(0);
	expect(nav.value('standardAppearanceTitleOffsetY')).toBe(0);
});

test('the inspector loads only the requested appearance and state and resolves edits by field id', () => {
	const nav = bar('navigationBar');
	const selection = { mode: 'Compact Scroll Edge', part: 'Back', state: 'Highlighted' };
	const id = 'compactScrollEdgeAppearanceBackHighlightedTitleColor';
	nav.change('standardAppearanceBlurStyle', 'prominent');
	nav.change(id, blue);
	const active = nav.data(selection);
	expect(active.bar).toMatchObject({
		...selection, parts: ['Button', 'Done', 'Back'], states: ['Normal', 'Highlighted', 'Disabled', 'Focused'],
	});
	expect(active.sections.filter(s => s.bar).map(s => s.bar)).toEqual([{ mode: selection.mode }, selection]);
	expect(active.sections.some(s => s.name === 'Additional Properties')).toBe(false);
	expect(nav.value(id, selection)).toEqual(blue);
	expect(nav.value(id, {})).toBeUndefined();
	expect(nav.value('standardAppearanceBlurStyle', {})).toBe('prominent');
	expect(nav.change(id, blue)).toEqual([]);
	expect(nav.fields(selection).every(field => /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(field.id))).toBe(true);
	expect(() => nav.change('standardAppearanceButtonSelectedTitleColor', blue)).toThrow();
	expect(() => nav.change('standardAppearanceBlurStyle', 'unknown')).toThrow();
	nav.change('standardAppearanceBlurStyle', '');
	expect(nav.text()).not.toContain('backgroundEffect');
});

test('unsupported layouts and states cannot become XML names or create missing containers', () => {
	const toolbar = bar('toolbar');
	expect(toolbar.data({ part: 'Back', state: 'Selected' }).bar).toMatchObject({ part: 'Button', state: 'Normal' });
	expect(() => toolbar.change('compactAppearanceBackNormalTitleColor', blue)).toThrow();
	const tabs = bar('tabBar');
	expect(tabs.data({ mode: 'Compact', state: 'Highlighted', part: 'constructor' }).bar).toMatchObject({
		modes: ['Standard', 'Scroll Edge'], mode: 'Standard', part: 'Stacked', state: 'Normal',
	});
	expect(() => tabs.change('standardAppearanceStackedHighlightedIconColor', blue)).toThrow();
	expect(() => tabs.change('standardAppearanceStackedItemPositioning', 'right')).toThrow();
	expect(() => tabs.change('scrollEdgeAppearanceStackedItemWidth', -1)).toThrow();
	expect(tabs.text()).not.toContain('<tabBarAppearance');
});

test('changing a state preserves its siblings, resources and unknown nested data', () => {
	const tabs = bar('tabBar');
	const selected = { part: 'Compact Inline', state: 'Selected' };
	const prefix = 'standardAppearanceCompactInlineSelected';
	tabs.change(prefix + 'BadgeBackgroundColor', blue);
	tabs.change('standardAppearanceCompactInlineDisabledIconColor', blue);
	tabs.change('standardAppearanceInlineSelectedTitleOffsetX', 3);
	tabs.change('scrollEdgeAppearanceCompactInlineSelectedBadgeTitleOffsetY', -4);
	expect(tabs.value(prefix + 'BadgeBackgroundColor', selected)).toEqual(blue);
	expect(tabs.value(prefix + 'BadgeTitleOffsetY', selected)).toBe(0);
	expect(tabs.value(prefix + 'IconColor', selected)).toEqual({ kind: 'default' });
	expect(tabs.text().match(/key="standardAppearance"/g)).toHaveLength(1);
	const preserved = '<future key="options" name="keep"/><!--retain-->';
	const text = tabs.text().replace('<tabBarItemStateAppearance key="selected">', '$&' + preserved);
	const doc = openDocument(text);
	const updated = applyEdits(text, setField(doc, doc.objects.get(tabs.id), prefix + 'BadgeColor', blue));
	expect(updated).toContain(preserved);
	const malformed = [
		'<tabBarItemStateAppearance key="selected" ref="ext"/>',
		'<tabBarItemStateAppearance key="selected"/><tabBarItemStateAppearance key="selected"/>',
		'<object key="selected"/>',
	];
	for (const inner of malformed) {
		const conflict = openDocument(text.replace(/<tabBarItemStateAppearance key="selected">[\s\S]*?<\/tabBarItemStateAppearance>/, inner));
		expect(() => setField(conflict, conflict.objects.get(tabs.id), prefix + 'BadgeColor', blue)).toThrow();
	}
});

test('custom appearances can be enabled empty and reset at the requested scope only', () => {
	const nav = bar('navigationBar');
	expect(nav.value('standardAppearanceCustom')).toBe(false);
	nav.change('standardAppearanceCustom', true);
	expect(nav.value('standardAppearanceCustom')).toBe(true);
	nav.change('standardAppearanceTitleCustom', true);
	nav.change('standardAppearanceTitleFont', { kind: 'system', size: 20 });
	nav.change('standardAppearanceTitleOffsetY', 2);
	nav.change('standardAppearanceButtonNormalImageSystemName', 'star.fill');
	nav.change('standardAppearanceButtonDisabledTitleColor', blue);
	nav.change('standardAppearanceBackFocusedTitleColor', blue);
	nav.change('scrollEdgeAppearanceBlurStyle', 'regular');
	expect(nav.value('standardAppearanceButtonCustom')).toBe(true);
	nav.change('standardAppearanceButtonCustom', false);
	expect(nav.text()).not.toContain('key="buttonAppearance"');
	expect(nav.text()).toContain('key="backButtonAppearance"');
	expect(nav.value('standardAppearanceTitleFont')).toMatchObject({ size: 20 });
	nav.change('standardAppearanceTitleCustom', false);
	expect(nav.value('standardAppearanceTitleCustom')).toBe(false);
	expect(nav.value('standardAppearanceTitleOffsetY')).toBe(2);
	nav.change('standardAppearanceCustom', false);
	expect(nav.text()).not.toContain('key="standardAppearance"');
	expect(nav.value('scrollEdgeAppearanceBlurStyle')).toBe('regular');
});

test('reset and replacement reject references, duplicate keys and unknown nested properties', () => {
	const tabs = bar('tabBar');
	const id = 'scrollEdgeAppearanceInlineNormalBadgeColor';
	tabs.change(id, blue);
	for (const extra of [' ref="other"', ' future="yes"']) {
		const doc = openDocument(tabs.text().replace('key="textColor"', 'key="textColor"' + extra));
		expect(() => setField(doc, doc.objects.get(tabs.id), id, { kind: 'default' })).toThrow();
		expect(() => setField(doc, doc.objects.get(tabs.id), 'scrollEdgeAppearanceCustom', false)).toThrow();
	}
	for (const extra of ['<!--keep-->', '<color key="textColor" red="1"/>', '<unknown key="metadata"/>']) {
		const doc = openDocument(tabs.text().replace('</textAttributes>', extra + '</textAttributes>'));
		expect(() => setField(doc, doc.objects.get(tabs.id), 'scrollEdgeAppearanceInlineCustom', false)).toThrow();
		expect(() => setField(doc, doc.objects.get(tabs.id), 'scrollEdgeAppearanceCustom', false)).toThrow();
	}
});

test.skipIf(!hasIbtool)('ibtool preserves the chosen bar, mode, part and state on write and compile', async () => {
	const font = { kind: 'boldSystem', size: 16 };
	const cases: [string, Selection, Record<string, unknown>][] = [
		['navigationBar', {}, {
			standardAppearanceCustom: true, standardAppearanceBlurStyle: 'systemThinMaterialDark',
			standardAppearanceTitleOffsetX: -2, standardAppearanceTitleOffsetY: 4,
			standardAppearanceTitleCustom: true, standardAppearanceTitleShadowX: 1, standardAppearanceTitleColor: blue,
			standardAppearanceButtonCustom: true, standardAppearanceButtonNormalTitleFont: font,
			standardAppearanceButtonNormalImage: 'star.fill', standardAppearanceButtonNormalImageSource: 'system',
			standardAppearanceButtonNormalImageSymbolScale: 'large', standardAppearanceButtonNormalImageOffsetY: -3,
		}],
		['navigationBar', { mode: 'Compact Scroll Edge', part: 'Back', state: 'Highlighted' }, {
			compactScrollEdgeAppearanceBackHighlightedTitleColor: blue, compactScrollEdgeAppearanceBackHighlightedTitleOffsetY: -1,
			compactScrollEdgeAppearanceBackHighlightedTitleShadowColor: blue, compactScrollEdgeAppearanceBackHighlightedTitleShadowX: 2,
		}],
		['navigationBar', { part: 'Done', state: 'Disabled' }, {
			standardAppearanceDoneDisabledImage: 'Muted', standardAppearanceDoneDisabledImageOffsetX: 3,
		}],
		['toolbar', { mode: 'Scroll Edge', state: 'Focused' }, {
			scrollEdgeAppearanceBlurStyle: 'systemChromeMaterialLight', scrollEdgeAppearanceButtonFocusedTitleOffsetMode: 'custom',
			scrollEdgeAppearanceButtonFocusedImageOffsetX: -5, scrollEdgeAppearanceButtonFocusedTitleColor: blue,
		}],
		['toolbar', { mode: 'Compact', part: 'Done' }, {
			compactAppearanceDoneNormalTitleFont: font, compactAppearanceDoneNormalImage: 'Check',
		}],
		['tabBar', { state: 'Selected' }, {
			standardAppearanceBlurStyle: 'regular', standardAppearanceStackedItemPositioning: 'centered',
			standardAppearanceStackedItemSpacing: 6, standardAppearanceStackedItemWidth: 70,
			standardAppearanceSelectionIndicatorTintColor: blue, standardAppearanceSelectionIndicatorImage: 'circle',
			standardAppearanceSelectionIndicatorImageSource: 'system', standardAppearanceSelectionIndicatorImageSymbolScale: 'small',
			standardAppearanceStackedSelectedTitleColor: blue, standardAppearanceStackedSelectedIconColor: blue,
			standardAppearanceStackedSelectedBadgeBackgroundColor: blue, standardAppearanceStackedSelectedBadgeFont: font,
			standardAppearanceStackedSelectedBadgeOffsetX: 2, standardAppearanceStackedSelectedBadgeOffsetY: -1,
			standardAppearanceStackedSelectedBadgeColor: blue, standardAppearanceStackedSelectedBadgeShadowColor: blue,
			standardAppearanceStackedSelectedBadgeShadowX: -2, standardAppearanceStackedSelectedBadgeShadowY: 3,
			standardAppearanceStackedSelectedBadgeTitleOffsetX: 4, standardAppearanceStackedSelectedBadgeTitleOffsetY: -5,
		}],
		['tabBar', { part: 'Inline', state: 'Disabled' }, {
			standardAppearanceInlineDisabledIconColor: blue, standardAppearanceInlineDisabledTitleOffsetX: 5,
		}],
		['tabBar', { mode: 'Scroll Edge', part: 'Compact Inline', state: 'Focused' }, {
			scrollEdgeAppearanceCompactInlineFocusedBadgeTitleOffsetX: -7, scrollEdgeAppearanceCompactInlineFocusedTitleFont: font,
		}],
	];
	let text = newStoryboard();
	const ids = new Map<string, string>();
	for (const [tag, , changes] of cases) {
		if (!ids.has(tag)) {
			const doc = openDocument(text);
			const { id, edits } = addObject(doc, doc.initialViewController!, tag);
			ids.set(tag, id);
			text = applyEdits(text, edits);
		}
		for (const [key, value] of Object.entries(changes)) {
			const doc = openDocument(text);
			text = applyEdits(text, setField(doc, doc.objects.get(ids.get(tag)!), key, value));
		}
	}
	const file = work.write('Bars.storyboard', text);
	const written = join(work.dir, 'Written.storyboard');
	const compiled = join(work.dir, 'Bars.storyboardc');
	const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--write', written, '--compile', compiled, file]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(existsSync(compiled)).toBe(true);
	expect(readReport(result.stdout)).toEqual({ issues: [] });
	const doc = openDocument(readFileSync(written, 'utf8'));
	for (const [tag, selection, expected] of cases) {
		const data = inspect(doc, ids.get(tag)!, undefined, undefined, selection)!;
		const fields = data.sections.flatMap(section => section.fields);
		for (const [key, value] of Object.entries(expected)) expect(fields.find(field => field.id === key)?.value, key).toEqual(value);
	}
}, 30000);
