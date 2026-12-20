import { expect, test } from 'bun:test';
import { inspect } from '../lib/inspect.js';
import { mapSettings } from '../lib/mapkit.js';
import { openDocument, brokenConnections } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, addScene, sceneKinds } from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';
import { applyEdits, attr, child } from '../lib/xml.js';

const start = openDocument(newStoryboard());
const map = addObject(start, start.initialViewController!, 'mapView');
const source = applyEdits(start.text, map.edits);
function edit(text: string, key: string, value: unknown, id = map.id) {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id)!, key, value));
}
const entry = (text: string, id = map.id) => openDocument(text).objects.get(id)!;
const fields = (text: string, id = map.id) => inspect(openDocument(text), id)!.sections.flatMap(s => s.fields);
const field = (text: string, key: string, id = map.id) => fields(text, id).find(item => item.id === key);
const settings = (text: string, id = map.id) => mapSettings(entry(text, id).el, text);

test('legacy map types and traffic read as MapKit configurations without rewriting the document', () => {
	for (const [type, configuration, realistic, muted] of [
		['standard', 'standard', false, false], ['satellite', 'imagery', false, false], ['hybrid', 'hybrid', false, false],
		['satelliteFlyover', 'imagery', true, false], ['hybridFlyover', 'hybrid', true, false], ['mutedStandard', 'standard', false, true],
	] as const) {
		const current = edit(source, 'mapType', type);
		expect(field(current, 'mapConfiguration')?.value).toBe(configuration);
		expect(field(current, 'realisticElevation')?.value).toBe(realistic);
		expect(settings(current)).toMatchObject({ configuration, realistic, muted, filter: 'none', categories: [] });
		expect(edit(current, 'mapConfiguration', configuration)).toBe(current);
		expect(edit(current, 'showsCompass', false)).toContain(`mapType="${type}"`);
	}
	const old = edit(edit(source, 'mapType', 'hybridFlyover'), 'showsTraffic', true);
	const changed = edit(old, 'mapConfiguration', 'standard');
	expect(settings(changed)).toMatchObject({ configuration: 'standard', realistic: true, showsTraffic: true });
	expect(attr(entry(changed).el, 'mapType')).toBeUndefined();
	expect(attr(entry(changed).el, 'showsTraffic')).toBeUndefined();
	expect(attr(child(entry(changed).el, 'standardMapConfiguration'), 'showsTraffic')).toBe('YES');
	expect(field(changed, 'mapType')).toBeUndefined();
	expect(field(changed, 'showsBuildings')).toBeUndefined();
	expect(() => edit(changed, 'mapType', 'satellite')).toThrow();
});

test('the modern configuration owns elevation, emphasis, traffic and conditional inspector rows', () => {
	const modern = edit(source, 'mapConfiguration', 'hybrid');
	const active = edit(edit(modern, 'realisticElevation', true), 'showsTraffic', true);
	expect(field(active, 'mutedEmphasis')).toBeUndefined();
	expect(() => edit(active, 'mapConfiguration', 'imagery')).toThrow(/traffic/i);
	const standard = edit(active, 'mapConfiguration', 'standard');
	const muted = edit(standard, 'mutedEmphasis', true);
	expect(settings(muted)).toMatchObject({ muted: true, realistic: true, showsTraffic: true });
	expect(() => edit(muted, 'mapConfiguration', 'hybrid')).toThrow(/muted/i);
	const cleared = edit(edit(muted, 'mutedEmphasis', false), 'showsTraffic', false);
	const imagery = edit(cleared, 'mapConfiguration', 'imagery');
	expect(settings(imagery)).toMatchObject({ configuration: 'imagery', realistic: true, showsTraffic: false });
	for (const key of ['mutedEmphasis', 'showsTraffic', 'pointOfInterestFilter']) {
		expect(field(imagery, key)).toBeUndefined();
		expect(() => edit(imagery, key, true)).toThrow();
	}
	expect(() => edit(imagery, 'mapConfiguration', '')).toThrow();
	expect(() => edit(imagery, 'mapConfiguration', 'unknown')).toThrow();
	expect(() => edit(imagery, 'realisticElevation', 'YES')).toThrow();
});

test('POI rows are unique, can be replaced or removed and survive compatible changes of mode', () => {
	const empty = edit(source, 'pointOfInterestFilter', 'inclusion');
	expect(field(empty, 'addCategory')?.values).toHaveLength(43);
	const cafe = edit(empty, 'addCategory', 'cafe');
	const both = edit(cafe, 'addCategory', 'evCharger');
	expect(settings(both)).toMatchObject({ filter: 'inclusion', categories: ['cafe', 'evCharger'] });
	expect(field(both, 'addCategory')!.values).not.toContain('evCharger');
	expect(field(both, 'categoryEvCharger')!.labels.evCharger).toBe('EV Charger');
	expect(() => edit(both, 'addCategory', 'cafe')).toThrow();
	expect(() => edit(both, 'categoryCafe', 'evCharger')).toThrow();
	expect(() => edit(both, 'addCategory', 'test</string>')).toThrow();
	const changed = edit(both, 'categoryCafe', 'amusementPark');
	expect(() => edit(changed, 'categoryCafe', 'museum')).toThrow();
	const exclude = edit(changed, 'pointOfInterestFilter', 'exclusion');
	const hybrid = edit(exclude, 'mapConfiguration', 'hybrid');
	expect(settings(hybrid)).toMatchObject({ filter: 'exclusion', categories: ['amusementPark', 'evCharger'] });
	expect(() => edit(hybrid, 'mapConfiguration', 'imagery')).toThrow(/filter/i);
	expect(() => edit(hybrid, 'pointOfInterestFilter', 'none')).toThrow(/remove/i);
	const one = edit(hybrid, 'categoryAmusementPark', 'remove');
	const none = edit(one, 'categoryEvCharger', 'remove');
	expect(settings(none)).toMatchObject({ filter: 'exclusion', categories: [] });
	const clear = edit(none, 'pointOfInterestFilter', 'none');
	expect(field(clear, 'addCategory')).toBeUndefined();
	expect(edit(clear, 'mapConfiguration', 'imagery')).toContain('<imageryMapConfiguration');
});

test('unknown category tokens and unrelated XML survive targeted edits and ambiguous encodings are protected', () => {
	const old = edit(edit(source, 'pointOfInterestFilter', 'inclusion'), 'addCategory', 'museum');
	const note = '<!-- keep --><string>futureMuseum</string>';
	const tagged = old.replace('<string>museum', note + '<string>museum');
	const changed = edit(edit(tagged, 'categoryMuseum', 'park'), 'realisticElevation', true);
	expect(changed).toContain(note);
	expect(settings(changed).categories).toEqual(['futureMuseum', 'park']);
	expect(() => edit(changed, 'pointOfInterestFilter', 'none')).toThrow();
	expect(() => edit(changed, 'addCategory', 'futureMuseum')).toThrow();
	const modern = '<standardMapConfiguration key="preferredConfiguration"';
	for (const bad of [
		old.replace(modern, modern + ' ref="other"'),
		old.replace(modern, '<futureMapConfiguration key="preferredConfiguration"').replace('</standardMapConfiguration>', '</futureMapConfiguration>'),
		old.replace(modern, '<standardMapConfiguration key="preferredConfiguration"/>' + modern),
		old.replace('<pointOfInterestFilter ', '<pointOfInterestFilter id="Ext-00-ref" '),
		old.replace('</pointOfInterestFilter>', '<excludedCategories/></pointOfInterestFilter>'),
		old.replace('<string>museum', '<string>museum</string><string>museum'),
		old.replace('<string>museum', '<string id="Ext-11-xyz">museum'),
	]) {
		expect(() => edit(bad, 'addCategory', 'stadium')).toThrow();
		expect(() => edit(bad, 'pointOfInterestFilter', 'none')).toThrow();
	}
	const mixed = old.replace('<mapView ', '<mapView mapType="mutedStandard" showsTraffic="YES" ');
	expect(settings(mixed)).toMatchObject({ muted: false, showsTraffic: false });
	expect(fields(mixed).filter(f => f.label.includes('Traffic'))).toHaveLength(1);
	expect(attr(child(entry(edit(mixed, 'showsTraffic', true)).el, 'standardMapConfiguration'), 'showsTraffic')).toBe('YES');
});

test('Look Around is an iOS scene with no root view, a local filter, simulated size and independent identity', () => {
	const scene = addScene(start, 'lookAroundViewController');
	const id = scene.id;
	const text = applyEdits(start.text, scene.edits);
	const doc = openDocument(text);
	const info = inspect(doc, id)!;
	expect(info.cls).toBe('MKLookAroundViewController');
	expect(info.library.some(item => item.kind === 'label')).toBe(false);
	expect(child(entry(text, id).el, 'view')).toBeUndefined();
	expect(field(text, 'navigationEnabled', id)?.value).toBe(false);
	expect(field(text, 'simulatedSizeMode', id)).toBeDefined();
	let updated = text;
	for (const [key, value] of [['navigationEnabled', true], ['showsRoadLabels', true], ['pointOfInterestFilter', 'exclusion'], ['addCategory', 'hotel']] as const) {
		updated = edit(updated, key, value, id);
	}
	expect(settings(updated, id)).toMatchObject({ filter: 'exclusion', categories: ['hotel'] });
	expect(attr(entry(updated, id).el, 'navigationEnabled')).toBe('YES');
	expect(attr(entry(updated, id).el, 'showsRoadLabels')).toBe('YES');
	expect(brokenConnections(openDocument(updated))).toEqual([]);
	expect(sceneKinds(doc)).toContain('lookAroundViewController');
	const appleTV = openDocument(start.text.replace('iOS.CocoaTouch', 'AppleTV'));
	expect(sceneKinds(appleTV)).not.toContain('lookAroundViewController');
	for (const invalid of [appleTV, openDocument(newXib()), openDocument(start.text.replace('<document ', '<document launchScreen="YES" '))]) {
		expect(() => addScene(invalid, 'lookAroundViewController')).toThrow();
	}
});

test('configuration changes never discard explicit legacy options or unknown modern values', () => {
	const explicit = source.replace('mapType="standard"', 'mapType="standard" showsBuildings="YES"');
	expect(() => edit(explicit, 'mapConfiguration', 'hybrid')).toThrow(/buildings/i);
	const changed = edit(edit(explicit, 'showsBuildings', false), 'mapConfiguration', 'hybrid');
	expect(attr(entry(changed).el, 'showsBuildings')).toBeUndefined();
	const old = edit(source, 'showsTraffic', true);
	expect(() => edit(old, 'mapType', 'satellite')).toThrow(/traffic/i);
	for (const value of ['emphasisStyle="future"', 'showsTraffic="2"', 'elevationStyle="other"']) {
		const tagged = changed.replace('<hybridMapConfiguration ', `<hybridMapConfiguration ${value} `);
		expect(() => edit(tagged, 'mapConfiguration', 'imagery')).toThrow();
	}
	const external = source.replace('</mapView>', '<reference key="showsTraffic" ref="Other"/></mapView>');
	expect(() => edit(external, 'showsTraffic', true)).toThrow();
	const filter = edit(source, 'pointOfInterestFilter', 'inclusion').replace('<includedCategories/>', '<includedCategories><!-- keep --></includedCategories>');
	expect(() => edit(filter, 'pointOfInterestFilter', 'none')).toThrow(/metadata/i);
	expect(edit(filter, 'addCategory', 'cafe')).toContain('<!-- keep -->');
});
