import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { drawOf } from '../lib/draw.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { imageValue, setField } from '../lib/props.js';
import { applyEdits } from '../lib/xml.js';
import { validate } from '../messages.js';

const story = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const fixture = (view: string) => `<document targetRuntime="iOS.CocoaTouch"><objects>${view}</objects></document>`;
const withSymbol = (text: string, name: string) => text.replace('</document>',
	`<resources><image name="${name}" catalog="system" width="19" height="16" custom="keep"/></resources></document>`);
const fields = (text: string, id = 'test') => {
	const inspector = inspect(openDocument(text), id)!;
	return [...inspector.identity, ...inspector.sections.flatMap(section => section.fields), ...inspector.size?.fields ?? []];
};
const value = (text: string, field: string, id = 'test') => fields(text, id).find(item => item.id === field)?.value;
const edit = (text: string, field: string, value: unknown, id = 'test') => {
	const message = validate({ type: 'setField', id, field, value })!;
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), message.field, message.value));
};

test('preferred behavioral style is shared only by buttons and sliders on iOS', () => {
	const key = 'preferredBehavioralStyle';
	for (const kind of ['button', 'slider']) {
		const text = fixture(`<${kind} id="test"/>`);
		expect(value(text, key)).toBe('automatic');
		expect(value(edit(text, key, 'pad'), key)).toBe('pad');
		expect(() => edit(text, key, 'desktop')).toThrow();
		const tv = edit(text, key, 'mac').replace('iOS.', 'tvOS.');
		expect(value(tv, key)).toBeUndefined();
		expect(() => edit(tv, key, 'pad')).toThrow(/no such property/);
	}
	expect(() => edit(fixture('<stepper id="test"/>'), key, 'pad')).toThrow(/no such property/);
});

test('control tooltips and pointer interaction are typed, scoped and preserve keyed strings', () => {
	const button = fixture('<button id="test"><state key="normal" title="Open"/></button>');
	expect(value(button, 'toolTip')).toBe('');
	expect(value(button, 'pointerInteractionEnabled')).toBe(false);
	expect(value(button, 'springLoaded')).toBe(false);
	const changed = edit(edit(button, 'pointerInteractionEnabled', true), 'toolTip', 'Open & Save');
	expect(changed).toContain('pointerInteraction="YES"');
	expect(changed).toContain('toolTip="Open &amp; Save"');
	expect(edit(changed, 'pointerInteractionEnabled', true)).toBe(changed);
	expect(() => edit(button, 'springLoaded', 'YES')).toThrow();
	expect(() => edit(fixture('<view id="test"/>'), 'toolTip', 'Wrong class')).toThrow();
	const tip = '<string key="toolTip">Line 1\nLine 2</string>';
	const shared = fixture(`<textField id="test">${tip}${tip}</textField>`);
	const updated = edit(shared, 'toolTip', 'Help\nMore');
	expect(updated.match(/Help\nMore/g)).toHaveLength(2);
	expect(edit(updated, 'toolTip', '')).not.toContain('key="toolTip"');
	expect(() => edit(shared.replace('Line 1', 'Conflicting'), 'toolTip', 'New')).toThrow();
	expect(() => edit(shared.replace('</textField>', tip + '</textField>'), 'toolTip', 'New')).toThrow();
});

test('tvOS excludes iOS control interactions without revealing them as additional properties', () => {
	const button = fixture('<button id="test" toolTip="Hint" pointerInteraction="YES" springLoaded="YES"/>').replace('iOS.', 'tvOS.');
	const text = fixture('<textView id="test" findInteractionEnabled="YES"/>').replace('iOS.', 'tvOS.');
	for (const [source, keys] of [[button, ['pointerInteractionEnabled', 'springLoaded', 'toolTip']], [text, ['findInteractionEnabled']]] as const) {
		expect(inspect(openDocument(source), 'test')!.sections.some(section => section.name === 'Additional Properties')).toBe(false);
		for (const key of keys) expect(() => edit(source, key, false)).toThrow(/no such property/);
	}
	expect(value(button, 'enabled')).toBe(true);
});

test('label strategies distinguish the omitted standard from an empty mask and preserve line breaking', () => {
	const plain = fixture('<label id="test" lineBreakMode="wordWrap"/>');
	expect(value(plain, 'lineBreakStrategy')).toBe('standard');
	expect(edit(plain, 'lineBreakStrategy', 'standard')).toBe(plain);
	const none = edit(plain, 'lineBreakStrategy', 'none');
	expect(none).toContain('<lineBreakStrategy key="lineBreakStrategy"/>');
	expect(value(none, 'lineBreakStrategy')).toBe('none');
	const indented = none.replace('key="lineBreakStrategy"/>', 'key="lineBreakStrategy">\n    </lineBreakStrategy>');
	expect(edit(indented, 'lineBreakStrategy', 'standard')).not.toContain('lineBreakStrategy');
	const both = edit(none, 'lineBreakStrategy', 'hangulWordPriorityAndPushOut');
	expect(both).toContain('pushOut="YES"');
	expect(both).toContain('hangulWordPriority="YES"');
	const only = edit(both, 'lineBreakStrategy', 'pushOut');
	expect(only).not.toContain('hangulWordPriority');
	expect(edit(only, 'lineBreakStrategy', '')).not.toContain('lineBreakStrategy');
	expect(value(only, 'lineBreakMode')).toBe('wordWrap');
	expect(() => edit(only, 'lineBreakStrategy', 'wordWrap')).toThrow();
	for (const extra of [' future="keep"', ' ref="target"', ' pushOut="invalid"']) {
		expect(() => edit(none.replace('key="lineBreakStrategy"', 'key="lineBreakStrategy"' + extra), 'lineBreakStrategy', 'standard')).toThrow();
	}
});

test('search bar position modes keep explicit zero offsets and reset the right pair only', () => {
	const source = fixture('<searchBar id="test" placeholder="Find"/>');
	expect(value(source, 'enabled')).toBe(true);
	expect(value(source, 'searchTextPositionMode')).toBe('default');
	const zero = edit(source, 'searchTextPositionMode', 'custom');
	expect(value(zero, 'searchTextPositionMode')).toBe('custom');
	expect(value(zero, 'searchTextPositionX')).toBe(0);
	const moved = edit(edit(zero, 'searchTextPositionY', -2.5), 'searchFieldBackgroundPositionX', 8);
	expect(value(moved, 'searchFieldBackgroundPositionMode')).toBe('custom');
	expect(value(moved, 'searchTextPositionY')).toBe(-2.5);
	const reset = edit(moved, 'searchTextPositionMode', 'default');
	expect(reset).not.toContain('key="searchTextPositionAdjustment"');
	expect(value(reset, 'searchFieldBackgroundPositionX')).toBe(8);
	expect(() => edit(zero.replace('/>', '><!--keep--></offsetWrapper>'), 'searchTextPositionMode', 'default')).toThrow();
	expect(() => edit(zero.replace('<offsetWrapper ', '<offsetWrapper future="keep" '), 'searchTextPositionMode', 'default')).toThrow();
	expect(() => edit(zero.replace('<offsetWrapper ', '<offsetWrapper id="outside" '), 'searchTextPositionX', 1)).toThrow();
});

test('password rules use a secure text field and protect unrelated traits and referenced values', () => {
	const field = fixture('<textField id="test" placeholder="New"><textInputTraits key="textInputTraits" keyboardType="asciiCapable"/></textField>');
	const rule = 'minlength: 12; allowed: [a&<>];';
	expect(value(field, 'passwordRules')).toBe('');
	expect(() => edit(field, 'passwordRules', rule)).toThrow(/secure entry/i);
	const secure = edit(field, 'secureTextEntry', true);
	const saved = edit(secure, 'passwordRules', rule);
	expect(saved).toContain('<passwordRules key="passwordRules" passwordRulesDescriptor="minlength: 12; allowed: [a&amp;&lt;&gt;];"/>');
	expect(value(saved, 'passwordRules')).toBe(rule);
	expect(edit(saved, 'passwordRules', rule)).toBe(saved);
	expect(value(edit(saved, 'passwordRules', 'minlength: 8;'), 'keyboardType')).toBe('asciiCapable');
	const removed = edit(saved, 'passwordRules', '');
	expect(removed).not.toContain('passwordRules');
	expect(value(removed, 'secureTextEntry')).toBe(true);
	expect(() => edit(saved.replace('<passwordRules ', '<passwordRules ref="other" '), 'passwordRules', 'minlength: 8;')).toThrow();
	expect(() => edit(saved.replace('</textInputTraits>', '<string key="passwordRules"/></textInputTraits>'), 'passwordRules', '')).toThrow();
	expect(() => edit(fixture('<textView id="test"/>'), 'passwordRules', rule)).toThrow();
});

test('bar appearances keep the standard, compact and scroll edge backgrounds independent', () => {
	const shadow = { kind: 'system', name: 'systemRedColor' };
	const bar = '<navigationBarAppearance key="standardAppearance" shadowImage="Keep" futureFlag="YES"><future key="style"/></navigationBarAppearance>';
	let xml = fixture(`<navigationBar id="test">${bar}<connections/></navigationBar>`);
	xml = edit(xml, 'scrollEdgeAppearanceShadowColor', shadow);
	xml = edit(xml, 'compactAppearanceBackgroundImage', 'Nav');
	xml = edit(xml, 'compactScrollEdgeAppearanceBackgroundImageSystemName', 'star.fill');
	xml = edit(xml, 'compactScrollEdgeAppearanceBackgroundImageSymbolScale', 'large');
	expect(xml).toContain(bar);
	expect(value(xml, 'scrollEdgeAppearanceShadowColor')).toEqual(shadow);
	expect(value(xml, 'standardAppearanceShadowImage')).toBe('Keep');
	expect(value(xml, 'compactAppearanceBackgroundImageSource')).toBe('asset');
	expect(value(xml, 'compactScrollEdgeAppearanceBackgroundImage')).toBe('star.fill');
	expect(value(xml, 'compactScrollEdgeAppearanceBackgroundImageSource')).toBe('system');
	expect(value(xml, 'compactScrollEdgeAppearanceBackgroundImageSymbolScale')).toBe('large');
	expect(edit(xml, 'scrollEdgeAppearanceShadowColor', shadow)).toBe(xml);
	xml = edit(xml, 'standardAppearanceBackgroundColor', shadow);
	expect(xml).toContain('futureFlag="YES"');
	expect(xml).toContain('<future key="style"/>');
	expect(xml.match(/key="standardAppearance"/g)).toHaveLength(1);
	expect(xml.lastIndexOf('</navigationBarAppearance>')).toBeLessThan(xml.indexOf('<connections/>'));
});

test('bar appearances reject references, other tags and ambiguous containers before writing', () => {
	const base = '<toolbarAppearance key="compactAppearance"/>';
	for (const inner of [base + base, '<toolbarAppearance key="compactAppearance" ref="a"/>', '<object key="compactAppearance"/>']) {
		const xml = fixture(`<toolbar id="test">${inner}</toolbar>`);
		expect(() => edit(xml, 'compactAppearanceShadowImage', 'New')).toThrow();
	}
	const tab = fixture('<tabBar id="test"/>');
	expect(() => edit(tab, 'compactAppearanceShadowImage', 'New')).toThrow();
	const xml = edit(edit(tab, 'selectionIndicatorImageSystemName', 'star'), 'standardAppearanceShadowImage', 'Shadow');
	expect(value(xml, 'selectionIndicatorImage')).toBe('star');
	expect(value(xml, 'standardAppearanceShadowImage')).toBe('Shadow');
});

test('table indexes and bar items use their own controls and collection selection defaults', () => {
	const blue = { kind: 'system', name: 'systemBlueColor' };
	const table = edit(story, 'sectionIndexTrackingBackgroundColor', blue, 'Tbl-01-jkl');
	expect(value(table, 'sectionIndexTrackingBackgroundColor', 'Tbl-01-jkl')).toEqual(blue);
	expect(value(table, 'sectionIndexColor', 'Tbl-01-jkl')).toEqual({ kind: 'default' });
	const item = edit(fixture('<barButtonItem id="test"/>'), 'changesSelectionAsPrimaryAction', true);
	expect(value(item, 'changesSelectionAsPrimaryAction')).toBe(true);
	expect(value(item, 'hidden')).toBe(false);
	expect(value(fixture('<collectionViewController id="test"/>'), 'clearsSelectionOnViewWillAppear')).toBe(true);
	expect(() => edit(fixture('<viewController id="test"/>'), 'modalInPopover', true)).toThrow();
});

test('defaults and an unchanged value never rewrite a property or a keyed child', () => {
	const text = fixture('<label id="test" alpha="1.000"><fontDescription key="fontDescription" type="system" pointSize="14.0" weight="semibold"/><color key="textColor" red="0.300" green="0.0" blue="0.0" alpha="1" colorSpace="custom" customColorSpace="displayP3"/></label>');
	expect(value(text, 'numberOfLines')).toBe(1);
	for (const field of ['alpha', 'numberOfLines', 'textColor', 'font', 'enabled']) {
		expect(edit(text, field, value(text, field)), field).toBe(text);
	}
	expect(value(story, 'extendedLayoutIncludesOpaqueBars', 'Hom-e1-vc1')).toBe(false);
	expect(value(story, 'definesPresentationContext', 'Hom-e1-vc1')).toBe(false);
	expect(edit(story, 'textAlignment', '', 'Ttl-lb-001')).not.toContain('Hello, Storyboard" textAlignment=');
});

test('a new button state keeps other states, writes a system resource and accepts only its own fields', () => {
	const button = 'Btn-01-xyz';
	const color = { kind: 'system', name: 'systemOrangeColor' };
	let text = edit(story, 'disabledTitleColor', color, button);
	text = edit(text, 'disabledTitle', 'Unavailable', button);
	text = edit(text, 'highlightedTitle', 'Now', button);
	text = edit(text, 'configurationImagePadding', 6, button);
	expect(value(text, 'title', button)).toBe('Button');
	expect(value(text, 'configurationTitle', button)).toBe('Go');
	expect(value(text, 'disabledTitleColor', button)).toEqual(color);
	expect(text).toContain('<state key="disabled" title="Unavailable">');
	expect(text).toContain('<state key="highlighted" title="Now"/>');
	expect(text).toContain('<systemColor name="systemOrangeColor">');
	expect(text).toContain('style="filled" title="Go" imagePadding="6"');
	expect(() => edit(text, 'disabledTitle', 'Oops', 'Ttl-lb-001')).toThrow(/no such property/);
});

test('segments keep their own titles, widths, images and enabled states after resizing', () => {
	const source = fixture('<segmentedControl id="test" selectedSegmentIndex="1"><segments><segment title="One"/><segment title="Two" enabled="NO"/></segments></segmentedControl>');
	expect(value(source, 'segmentCount')).toBe(2);
	expect(value(source, 'segment0Enabled')).toBe(true);
	expect(value(source, 'segment1Enabled')).toBe(false);
	let text = edit(source, 'segmentCount', 3);
	text = edit(text, 'segment2Title', 'Third & Last');
	text = edit(text, 'segment2Width', 35.5);
	text = edit(text, 'segment0Image', 'Bookmark');
	expect(value(text, 'segment0Image')).toBe('Bookmark');
	expect(value(text, 'segment0Title')).toBe('');
	expect(value(text, 'segment1Title')).toBe('Two');
	expect(value(text, 'segment2Title')).toBe('Third & Last');
	expect(value(text, 'segment2Width')).toBe(35.5);
	expect(() => edit(text, 'selectedSegmentIndex', 3)).toThrow();
	expect(() => edit(text, 'segment3Enabled', false)).toThrow();
	expect(() => edit(text, 'segmentCount', 1e7)).toThrow();
	text = edit(text, 'segmentCount', 1);
	expect(value(text, 'segmentCount')).toBe(1);
	expect(value(text, 'selectedSegmentIndex')).toBe(-1);
	expect(text).not.toContain('Third');
	expect(() => edit(text, 'segment2Width', 10)).toThrow();
});

test('input traits are shared by text fields and views, and switching a trait keeps its siblings', () => {
	for (const tag of ['textField', 'textView']) {
		const text = fixture(`<${tag} id="test"><textInputTraits key="textInputTraits" keyboardType="emailAddress"/></${tag}>`);
		const out = edit(edit(text, 'keyboardAppearance', 'dark'), 'enablesReturnKeyAutomatically', true);
		expect(out).toContain('keyboardType="emailAddress" keyboardAppearance="alert" enablesReturnKeyAutomatically="YES"');
		expect(value(out, 'enablesReturnKeyAutomatically')).toBe(true);
		expect(() => edit(out, 'keyboardAppearance', 'invalid')).toThrow(/not one of/);
	}
});

test('additional attributes are typed from this object and cannot name a different or structural attribute', () => {
	const original = fixture('<newView id="test" key="view" customClass="NewView" sceneMemberID="viewController" futureOption="YES" futureSize="2.5" caption="A" firstItem="other" target="gone" customDelegate="Aaa-bB-Ccc" dataObject="other"><connections><outlet property="binding" destination="other" id="output"/></connections></newView><view id="other"/>');
	const data = inspect(openDocument(original), 'test')!;
	const extras = data.sections.flatMap(section => section.fields);
	expect(extras.map(item => item.value)).toEqual([true, 2.5, 'A']);
	const [toggle, size, caption] = extras;
	const edited = edit(edit(edit(original, toggle.id, false), size.id, 3), caption.id, '" attr="x"><view id="forged"/>');
	expect(edited).toContain('futureOption="NO" futureSize="3" caption="&quot; attr=&quot;x&quot;&gt;');
	expect(openDocument(edited).objects.size).toBe(2);
	expect(edited).toContain('firstItem="other" target="gone" customDelegate="Aaa-bB-Ccc" dataObject="other"');
	for (const field of ['id', 'key', 'sceneMemberID', 'destination', 'firstItem', 'target', 'caption', 'customDelegate', 'constructor', 'toString']) {
		expect(() => edit(edited, field, 'x')).toThrow(/no such property/);
	}
	expect(() => edit(edited, size.id, '3')).toThrow();
	expect(() => edit(edited, toggle.id, 'NO')).toThrow();
	expect(() => edit(edited, caption.id, 'x', 'other')).toThrow();
	expect(() => edit(edited.replace('caption=', 'newCaption='), caption.id, 'x')).toThrow();
	expect(() => edit(edited, caption.id, '\u0000')).toThrow();
});

test('unrecognized XML tag names cannot access Object.prototype through schema lookups', () => {
	for (const tag of ['constructor', '__proto__', 'toString']) {
		const text = fixture(`<${tag} id="test" title="Test"/>`);
		const data = inspect(openDocument(text), 'test')!;
		expect(typeof data.title).toBe('string');
		expect(fields(text).some(item => item.value === 'Test')).toBe(true);
	}
});

test('data detection requires a noneditable text view and the inspector guards both directions', () => {
	const text = fixture('<textView id="test" text="Link &amp; Phone"/>');
	expect(value(text, 'text')).toBe('Link & Phone');
	expect(() => edit(text, 'detectPhoneNumber', true)).toThrow(/Editable/);
	const phone = edit(edit(text, 'editable', false), 'detectPhoneNumber', true);
	expect(() => edit(phone, 'editable', true)).toThrow(/data detection/);
	expect(value(edit(edit(phone, 'detectPhoneNumber', false), 'editable', true), 'editable')).toBe(true);
});

test('autoresizing keeps each dimension and margin independent', () => {
	const view = 'Hvw-01-abc';
	expect(value(story, 'widthSizable', view)).toBe(true);
	const edited = edit(edit(story, 'widthSizable', false, view), 'flexibleMinY', true, view);
	expect(value(edited, 'heightSizable', view)).toBe(true);
	expect(value(edited, 'flexibleMinY', view)).toBe(true);
	expect(value(edited, 'widthSizable', view)).toBe(false);
});

test('system symbol image references and multiline text keep their storage representation', () => {
	const image = withSymbol(fixture('<imageView id="test"><imageReference key="image" image="pencil" catalog="system" symbolScale="large"/></imageView>'), 'pencil.circle');
	expect(value(image, 'image')).toBe('pencil');
	expect(edit(image, 'image', 'pencil.circle')).toBe(image.replace('pencil', 'pencil.circle'));
	const text = fixture('<textView id="test" text="One"/>');
	expect(edit(text, 'text', 'Two\nThree')).toBe(text.replace('One', 'Two&#10;Three'));
});

test('date pickers reject illegal dates, intervals and inverted bounds', () => {
	const source = fixture('<datePicker id="test"/>');
	expect(() => edit(source, 'date', '2026-02-31')).toThrow();
	expect(() => edit(source, 'minuteInterval', 7)).toThrow();
	const text = edit(source, 'minimumDate', '2027-01-02');
	expect(() => edit(text, 'maximumDate', '2026-01-03')).toThrow();
	expect(value(edit(text, 'date', '2028-12-31'), 'date')).toBe('2028-12-31T00:00:00Z');
	expect(value(edit(text, 'minimumDate', ''), 'minimumDate')).toBeUndefined();
});

test('custom scalar properties on nested IB values stay with their own holder', () => {
	const text = fixture('<button id="test"><state key="normal" title="Normal" tracking="0.5"/><state key="disabled" tracking="1.5"><string key="tooltip">Disabled</string></state><buttonConfiguration key="configuration" style="tinted" supportsBadges="YES"><imageReference key="image" catalog="system" image="pencil" symbolScale="large"/></buttonConfiguration><variation key="heightClass=compact" future="text"/><connections><outlet id="one" property="name" destination="gone" future="secret"/></connections></button>');
	const extras = inspect(openDocument(text), 'test')!.sections.find(section => section.name === 'Additional Properties')!.fields;
	expect(extras.map(item => item.value)).toEqual([0.5, 1.5, 'Disabled', true]);
	expect(value(text, 'configurationImageSymbolScale')).toBe('large');
	const after = edit(edit(text, extras[1].id, 2), extras[2].id, 'Not & Now');
	expect(after).toBe(text.replace('1.5', '2').replace('>Disabled<', '>Not &amp; Now<'));
	expect(() => edit(after, extras[2].id, 'abc-de-fgh')).toThrow();
	expect(() => edit(after.replace('key="disabled"', 'key="highlighted"'), extras[1].id, 3)).toThrow();
});

test('scalar values cannot modify references, XML metadata or unrecognized object graphs', () => {
	const text = fixture('<customWidget id="test" sourceID="unknown" destinationId="missing" delegate="absent" reference="missing" owner="gone" ref="missing" xmlVersion="1" futureText="A"><string key="unknown">Known</string><opaque key="retained" id="others" value="gone"/><color key="tint" systemColor="systemRedColor" id="bad"/><color key="accent" ref="other"/><string key="collision">First</string><string key="collision">Second</string></customWidget>');
	const extras = inspect(openDocument(text), 'test')!.sections.flatMap(section => section.fields);
	expect(extras.map(item => item.value)).toEqual(['A', 'Known']);
	for (const reference of ['others', 'test', 'aaa-bb-ccc']) expect(() => edit(text, extras[0].id, reference)).toThrow();
	const invalid = fixture('<segmentedControl id="test"><segments><segment title="A"/><segment title="B"><mask><subtree id="hidden"/></mask></segment></segments></segmentedControl>');
	expect(() => edit(invalid, 'segmentCount', 1)).toThrow();
});

test('a label or button title may be stored in a keyed string instead of an attribute', () => {
	const label = fixture('<label id="test"><string key="text" future="A">First\nLine</string></label>');
	expect(value(label, 'text')).toBe('First\nLine');
	expect(edit(label, 'text', 'Second\nLine & More')).toBe(label.replace('First\nLine', 'Second\nLine &amp; More'));
	const button = fixture('<button id="test"><state key="selected"><string key="title" marker="1"/></state></button>');
	expect(edit(button, 'selectedTitle', 'Ready')).toBe(button.replace('marker="1"/>', 'marker="1">Ready</string>'));
});

test('editing one aspect of a font or color keeps its other attributes and unrecognized metadata', () => {
	const text = fixture('<label id="test"><fontDescription key="fontDescription" type="system" pointSize="14.0" weight="semibold" extension="A"/><color key="textColor" red="0.300" green="0.0" blue="0.0" alpha="1" colorSpace="custom" customColorSpace="displayP3" marker="x"/></label>');
	const font = edit(text, 'font', { kind: 'system', size: 18 });
	expect(font).toBe(text.replace('14.0', '18'));
	const color = edit(text, 'textColor', { kind: 'rgb', r: 0.3, g: 0.1, b: 0, a: 1 });
	expect(color).toBe(text.replace('green="0.0"', 'green="0.1"'));
	const search = fixture('<searchBar id="test"><scopeButtonTitles marker="A"><string>One</string><!-- keep --><string>Two</string></scopeButtonTitles></searchBar>');
	expect(edit(search, 'scopeButtonTitles', 'One\nChanges')).toBe(search.replace('>Two<', '>Changes<'));
});

test('system font weight follows the font and preserves the point size and private metadata', () => {
	const label = fixture('<label id="test"><fontDescription key="fontDescription" type="system" pointSize="17.0" extension="A"/></label>');
	expect(value(label, 'fontWeight')).toBe('regular');
	const weighted = edit(label, 'fontWeight', 'semibold');
	expect(value(weighted, 'font')).toEqual({ kind: 'system', size: 17, weight: 'semibold' });
	expect(edit(weighted, 'fontWeight', 'semibold')).toBe(weighted);
	const bold = edit(weighted, 'fontWeight', 'bold');
	expect(bold).toBe(label.replace('type="system"', 'type="boldSystem"'));
	expect(value(bold, 'fontWeight')).toBe('bold');
	expect(edit(bold, 'fontWeight', 'regular')).toBe(label);
	expect(() => edit(label, 'fontWeight', 'unknown')).toThrow();
	expect(() => edit(label, 'font', { kind: 'system', size: 17, weight: 'bad' })).toThrow();
	expect(() => edit(label.replace('type="system"', 'type="italicSystem"'), 'fontWeight', 'bold')).toThrow();
});

test('a symbol scale belongs to its exact state and never turns an asset into a symbol', () => {
	const text = withSymbol(fixture('<button id="test"><state key="normal" image="asset"/><state key="selected"><imageReference key="image" image="star" catalog="system"/></state><buttonConfiguration key="configuration"><imageReference key="image" image="heart" catalog="system" symbolScale="small"/></buttonConfiguration></button>'), 'heart');
	expect(value(text, 'selectedImageSymbolScale')).toBe('default');
	expect(edit(text, 'configurationImageSymbolScale', 'large')).toBe(text.replace('small', 'large'));
	expect(() => edit(text, 'imageSymbolScale', 'small')).toThrow();
	expect(() => edit(text, 'selectedImageSymbolScale', 'huge')).toThrow();
	expect(() => edit(edit(text, 'selectedImage', ''), 'selectedImageSymbolScale', 'small')).toThrow();
});

test('image sources switch between asset and SF Symbol without changing other keys', () => {
	const source = fixture('<imageView id="test" image="star"><imageReference key="highlightedImage" image="heart" catalog="system" symbolScale="small"/></imageView>');
	expect(value(source, 'imageSource')).toBe('asset');
	expect(value(source, 'highlightedImageSource')).toBe('system');
	const symbol = edit(source, 'imageSource', 'system');
	expect(value(symbol, 'image')).toBe('star');
	expect(edit(symbol, 'imageSource', 'system')).toBe(symbol);
	const large = edit(symbol, 'imageSymbolScale', 'large');
	const el = openDocument(large).objects.get('test').el;
	expect(imageValue(el)).toEqual({ image: 'star', symbol: true, symbolScale: 'large' });
	expect(imageValue(el, 'highlightedImage')).toEqual({ image: 'heart', symbol: true, symbolScale: 'small' });
	expect(imageValue(el, 'missing')).toBeUndefined();
	const asset = edit(large, 'imageSource', 'asset');
	expect(imageValue(openDocument(asset).objects.get('test').el)).toEqual({ image: 'star', symbol: false });
	expect(value(asset, 'highlightedImageSymbolScale')).toBe('small');
	expect(edit(asset, 'image', 'My Icon')).toContain('image="My Icon"');
	expect(() => edit(asset, 'imageSource', 'other')).toThrow();
	expect(() => edit(asset, 'imageSymbolScale', 'large')).toThrow();
});

test('direct system images keep their catalog on rename and never apply it to the highlight', () => {
	const source = withSymbol(fixture('<imageView id="test" image="star.fill" catalog="system" highlighted="YES" highlightedImage="Highlight"/>'), 'star');
	expect(value(source, 'imageSource')).toBe('system');
	expect(value(source, 'highlightedImageSource')).toBe('asset');
	expect(drawOf(openDocument(source).objects.get('test'))).toMatchObject({ image: 'Highlight' });
	expect(drawOf(openDocument(source).objects.get('test')).symbol).toBeUndefined();
	expect(() => edit(source, 'image', 'My Image')).toThrow();
	const renamed = edit(source, 'image', 'star');
	expect(renamed).toBe(source.replace('star.fill', 'star'));
	const scaled = edit(renamed, 'imageSymbolScale', 'small');
	expect(imageValue(openDocument(scaled).objects.get('test').el)).toEqual({ image: 'star', symbol: true, symbolScale: 'small' });
	expect(value(scaled, 'highlightedImage')).toBe('Highlight');
	expect(edit(renamed, 'imageSource', 'asset')).toBe(renamed.replace(' catalog="system"', ''));
	expect(edit(renamed, 'image', '')).toBe(renamed.replace(' image="star" catalog="system"', ''));
});

test('adding the first symbol creates the exact missing holder and preserves configured titles', () => {
	let button = fixture('<button id="test"><state key="normal" title="Press"/></button>');
	button = edit(button, 'configurationImageSystemName', 'square.and.arrow.up');
	button = edit(button, 'disabledImageSystemName', 'lock.fill');
	expect(value(button, 'configurationImage')).toBe('square.and.arrow.up');
	expect(value(button, 'disabledImageSource')).toBe('system');
	expect(value(button, 'disabledImage')).toBe('lock.fill');
	expect(value(button, 'title')).toBe('Press');
	expect(value(button, 'image')).toBeUndefined();
	expect(() => edit(button, 'configurationImageSystemName', 'stale')).toThrow();
	const input = fixture('<segmentedControl id="test"><segments><segment title="First"/><segment title="Other"/></segments></segmentedControl>');
	const segmented = edit(input, 'segment0ImageSystemName', 'star');
	expect(value(segmented, 'segment0Title')).toBe('');
	expect(value(segmented, 'segment0Image')).toBe('star');
	expect(value(segmented, 'segment1Title')).toBe('Other');
	const restored = edit(segmented, 'segment0Title', 'First');
	expect(value(restored, 'segment0Image')).toBeUndefined();
	expect(value(edit(restored, 'segment0Title', ''), 'segment0Title')).toBe('');
	const imported = input.replace('title="First"', 'image="First"');
	expect(value(edit(imported, 'segment0Image', ''), 'segment0Title')).toBe('');
});

test('image edits reject ambiguous representations, object references and destructive conversions', () => {
	const ref = '<imageReference key="image" catalog="system" image="heart"/>';
	for (const text of [ref + ref, ref.replace('catalog=', 'ref="owner" catalog='), ref.replace('/>', '><child/></imageReference>')]) {
		const source = fixture(`<imageView id="test">${text}</imageView>`);
		expect(() => edit(source, 'image', 'star')).toThrow();
		expect(() => edit(source, 'imageSource', 'asset')).toThrow();
	}
	const ambiguous = fixture(`<imageView id="test" image="Asset">${ref}</imageView>`);
	expect(() => edit(ambiguous, 'image', 'star')).toThrow();
	const extra = withSymbol(fixture(`<imageView id="test">${ref.replace('/>', ' future="preserved"/>')}</imageView>`), 'star');
	expect(edit(extra, 'image', 'star')).toBe(extra.replace('heart', 'star'));
	expect(() => edit(extra, 'imageSource', 'asset')).toThrow();
	for (const name of ['star\nimage', '../star', 'star other', 'bad<key', 'a'.repeat(257)]) {
		expect(() => edit(fixture('<imageView id="test"/>'), 'imageSystemName', name)).toThrow();
	}
});

test('the first configured background creates only the required parents and validates its values', () => {
	const button = fixture('<button id="test"><state key="normal" title="Legacy"/><connections><action selector="next:" destination="other" id="abc-de-fgh"/></connections></button>');
	let text = edit(button, 'configurationStrokeWidth', 2);
	expect(text).toContain('<buttonConfiguration key="configuration" style="plain">');
	expect(text).toContain('<backgroundConfiguration key="background" strokeWidth="2"/>');
	text = edit(text, 'configurationCornerRadius', 10);
	const color = { kind: 'system', name: 'systemBlueColor' };
	text = edit(text, 'configurationStrokeColor', color);
	expect(value(text, 'title')).toBe('Legacy');
	expect(value(text, 'configurationStrokeColor')).toEqual(color);
	expect(text.match(/<backgroundConfiguration /g)).toHaveLength(1);
	expect(text).toContain('<action selector="next:" destination="other" id="abc-de-fgh"/>');
	expect(() => edit(text, 'configurationStrokeWidth', -1)).toThrow();
	expect(() => edit(text, 'configurationStyle', 'borderedProminent')).toThrow();
});

test('cell fields can only follow the unique label or image inside this content view', () => {
	const cell = 'Cel-01-pqr';
	expect(value(story, 'cellText', cell)).toBe('Title');
	expect(edit(story, 'cellText', 'One & Two', cell)).toBe(story.replace('text="Title"', 'text="One &amp; Two"'));
	expect(() => edit(story.replace('textLabel="Cl1-01-mno"', 'textLabel="Ttl-lb-001"'), 'cellText', 'Other', cell)).toThrow();
	expect(() => edit(story.replace('id="Lb1-01-pqr"', 'id="Cl1-01-mno"'), 'cellText', 'Other', cell)).toThrow();
	const content = '<label id="detail" text="Second"/><imageView id="photo" image="avatar"/>';
	const detail = fixture(`<tableViewCell id="test" detailTextLabel="detail" imageView="photo"><tableViewCellContentView key="contentView" id="content" tableViewCell="test"><subviews>${content}</subviews></tableViewCellContentView></tableViewCell>`);
	expect(edit(detail, 'cellDetailText', 'New')).toBe(detail.replace('Second', 'New'));
	expect(edit(detail, 'cellImage', 'person')).toBe(detail.replace('avatar', 'person'));
});

test('a prototype keeps a unique identifier and its data source structure', () => {
	const table = fixture('<tableView id="table" dataMode="prototypes"><prototypes><tableViewCell id="test" reuseIdentifier="First"/><tableViewCell id="two" reuseIdentifier="Second"/></prototypes></tableView>');
	expect(() => edit(table, 'reuseIdentifier', 'Second')).toThrow();
	expect(() => edit(table, 'reuseIdentifier', ' ')).toThrow();
	expect(edit(table, 'reuseIdentifier', 'Third')).toBe(table.replace('First', 'Third'));
	expect(() => edit(table, 'dataMode', 'static', 'table')).toThrow();
	expect(fields(table, 'table').map(field => field.value)).not.toContain('prototypes');
});

test('setting and resetting a collection size preserves the other axis and never drops unknown metadata', () => {
	const cell = fixture('<collectionViewCell id="test"><rect key="frame" x="0" y="0" width="128" height="72"/></collectionViewCell>');
	const custom = edit(cell, 'customSizeWidth', 186);
	expect(value(custom, 'customSizeHeight')).toBe(72);
	expect(value(custom, 'customSizeMode')).toBe('custom');
	expect(edit(custom, 'customSizeMode', 'default').replace(/>\s+</g, '><')).toBe(cell);
	expect(() => edit(cell, 'customSizeWidth', 0)).toThrow();
	expect(() => edit(custom.replace('key="customSize"', 'key="customSize" future="keep"'), 'customSizeMode', 'default')).toThrow();
	const layout = fixture('<collectionViewFlowLayout id="test"><size key="itemSize" width="100" height="46"/></collectionViewFlowLayout>');
	const auto = edit(layout, 'estimatedItemSizeMode', 'automatic');
	expect(auto).toContain('<size key="estimatedItemSize" width="-1" height="-1"/>');
	const sized = edit(auto, 'estimatedItemSizeHeight', 58);
	expect(value(sized, 'estimatedItemSizeWidth')).toBe(100);
	expect(value(sized, 'estimatedItemSizeMode')).toBe('custom');
	expect(edit(sized, 'estimatedItemSizeMode', 'none').replace(/>\s+</g, '><')).toBe(layout);
});

test('menu fields keep the command action separate from edit values', () => {
	const text = fixture('<menu id="menu" title="Menu"><children><command title="Open" id="test"><connections><action selector="open:" destination="owner" id="abc-de-fgh"/></connections></command></children></menu>');
	expect(value(text, 'menuElementState')).toBe('off');
	expect(edit(text, 'title', 'Open & Save')).toBe(text.replace('title="Open"', 'title="Open &amp; Save"'));
	expect(edit(text, 'menuIdentifier', 'app.menu', 'menu')).toContain('identifier="app.menu"');
	for (const key of ['selector', 'action', 'destination', 'id', 'input', 'image']) expect(() => edit(text, key, 'other')).toThrow();
	expect(() => edit(text, 'menuElementState', 'selected')).toThrow();
});

test('range, zoom and page changes never persist an out-of-bounds selection', () => {
	const stepper = fixture('<stepper id="test" value="12" minimumValue="10" maximumValue="20"/>');
	expect(() => edit(stepper, 'value', 25)).toThrow();
	expect(() => edit(stepper, 'stepValue', 0)).toThrow();
	expect(() => edit(stepper, 'minimumValue', 30)).toThrow();
	expect(value(edit(stepper, 'maximumValue', 11), 'value')).toBe(11);
	const slider = fixture('<slider id="test"/>');
	expect(() => edit(slider, 'value', 2)).toThrow();
	expect(value(edit(slider, 'minValue', 0.5), 'value')).toBe(0.5);
	const scroll = fixture('<scrollView id="test" minimumZoomScale="1.5"/>');
	expect(() => edit(scroll, 'maximumZoomScale', 1.1)).toThrow();
	const page = fixture('<pageControl id="test" numberOfPages="3" currentPage="2"/>');
	expect(() => edit(page, 'currentPage', 3)).toThrow();
	expect(value(edit(page, 'numberOfPages', 2), 'currentPage')).toBe(1);
});

test('nested button typography, locale and visual effects create only the required property nodes', () => {
	const btn = fixture('<button id="test"/>');
	const font = { kind: 'system', size: 20 };
	const title = edit(btn, 'configurationTitleFont', font);
	const subtitle = edit(title, 'configurationSubtitleFont', { kind: 'boldSystem', size: 14 });
	expect(value(subtitle, 'configurationTitleFont')).toEqual(font);
	expect(subtitle.match(/<buttonConfiguration /g)).toHaveLength(1);
	expect(value(edit(subtitle, 'configurationSubtitleFont', { kind: 'default' }), 'configurationSubtitleFont')).toEqual({ kind: 'default' });
	const date = fixture('<datePicker id="test"/>');
	expect(edit(date, 'localeIdentifier', 'de_DE')).toContain('<locale key="locale" localeIdentifier="de_DE"/>');
	expect(() => edit(date, 'localeIdentifier', '" bad="text')).toThrow();
	const view = fixture('<visualEffectView id="test"><blurEffect style="dark"/></visualEffectView>');
	const effect = edit(view, 'vibrancyStyle', 'fill');
	expect(effect).toContain('<vibrancyEffect style="fill"><blurEffect style="dark"/></vibrancyEffect>');
	expect(value(effect, 'blurStyle')).toBe('dark');
	const light = edit(effect, 'blurStyle', 'light');
	expect(edit(light, 'vibrancyStyle', '')).toBe(view.replace('dark', 'light'));
});

test('scrolling pages and gesture recognizer bounds reject combinations that cannot be represented', () => {
	const pages = fixture('<pageViewController id="test" transitionStyle="scroll"/>');
	expect(value(edit(pages, 'spineLocation', ''), 'spineLocation')).toBe('none');
	expect(() => edit(pages, 'doubleSided', true)).toThrow(/scroll/i);
	expect(() => edit(pages, 'spineLocation', 'mid')).toThrow(/scroll/i);
	const curled = edit(edit(pages, 'transitionStyle', 'pageCurl'), 'doubleSided', true);
	expect(() => edit(curled, 'transitionStyle', 'scroll')).toThrow(/scroll/i);
	const gesture = fixture('<panGestureRecognizer id="test" minimumNumberOfTouches="2"/>');
	expect(() => edit(gesture, 'maximumNumberOfTouches', 1)).toThrow(/touch/i);
	expect(value(edit(gesture, 'maximumNumberOfTouches', 3), 'maximumNumberOfTouches')).toBe(3);
});

test('unknown views use known validation for attributes that are present and isolate extra fields', () => {
	const view = fixture('<vendorWidget id="test" alpha="0.3" contentMode="center" futureValue="A"><rect key="frame" x="1" y="2" width="3" height="4"/></vendorWidget>');
	const inspector = inspect(openDocument(view), 'test')!;
	expect(inspector.sections.map(s => s.name)).toEqual(['Attributes', 'Additional Properties']);
	expect(value(view, 'alpha')).toBe(0.3);
	expect(value(view, 'contentMode')).toBe('center');
	expect(() => edit(view, 'contentMode', 'invalid')).toThrow(/not one of/);
	expect(() => edit(view, 'alpha', 42)).toThrow(/number/);
	expect(() => edit(view, 'opaque', false)).toThrow(/no such property/);
	expect(inspector.sections.at(-1)!.fields.map(field => field.value)).toEqual(['A']);
	const segment = fixture('<segmentedControl id="test"><segments><segment title="A" extra="A"/><segment title="B" extra="B"/></segments></segmentedControl>');
	const extras = inspect(openDocument(segment), 'test')!.sections.at(-1)!.fields;
	expect(extras.map(item => item.value)).toEqual(['A', 'B']);
	expect(edit(segment, extras[0].id, 'First')).toBe(segment.replace('extra="A"', 'extra="First"'));
});

test('an explicit switch from bold to regular works for a weighted system font', () => {
	const label = fixture('<label id="test"><fontDescription key="fontDescription" type="system" weight="bold" pointSize="17" marker="P"/></label>');
	expect(value(label, 'font')).toEqual({ kind: 'boldSystem', size: 17 });
	expect(edit(label, 'font', { kind: 'system', size: 17 })).toBe(label.replace(' weight="bold"', ''));
	expect(edit(label, 'font', { kind: 'boldSystem', size: 22 })).toBe(label.replace('pointSize="17"', 'pointSize="22"'));
});
