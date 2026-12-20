import { afterAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { mapSettings } from '../lib/mapkit.js';
import { openDocument } from '../lib/model.js';
import { parsePlist } from '../lib/plistread.js';
import { setField } from '../lib/props.js';
import { addObject, addScene } from '../lib/structure.js';
import { newStoryboard, newXib } from '../lib/templates.js';
import { applyEdits } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

test.skipIf(!hasIbtool)('Interface Builder compiles and reopens MapKit configurations, POI filters and Look Around', async () => {
	const configuration = 'ibInspectedPreferredConfiguration';
	const poi = configuration + 'PointOfInterestFilter';
	const query = (name: string, keys: string[]) =>
		`<key>${name}</key><array>${keys.map(key => `<string>${key}</string>`).join('')}</array>`;
	const keys = work.write('Map.plist', '<plist version="1.0"><dict>' +
		query('IBMKMapView', [configuration + 'Choice', configuration + 'ElevationStyle', 'ibInspectedStandardMapConfigurationEmphasisStyle',
			'ibInspectedHybridMapConfigurationShowsTraffic', poi + 'IncludedCategories', poi + 'ExcludedCategories']) +
		query('IBMKLookAroundViewController', ['navigationEnabled', 'showsRoadLabels', 'ibInspectedPointOfInterestFilterExcludedCategories']) +
		'</dict></plist>');
	for (const xib of [false, true]) {
		let doc = openDocument(xib ? newXib() : newStoryboard());
		const parent = xib ? doc.topLevel.find(item => item.tag === 'view')!.id : doc.initialViewController!;
		const update = op => {
			doc = openDocument(applyEdits(doc.text, op.edits));
			return op.id;
		};
		const edit = (id: string, key: string, value: string | boolean) => update({ edits: setField(doc, doc.objects.get(id)!, key, value) });
		const standard = update(addObject(doc, parent, 'mapView'));
		edit(standard, 'mapType', 'mutedStandard');
		edit(standard, 'pointOfInterestFilter', 'inclusion');
		edit(standard, 'addCategory', 'amusementPark');
		edit(standard, 'addCategory', 'atm');
		edit(standard, 'realisticElevation', true);
		const hybrid = update(addObject(doc, parent, 'mapView'));
		edit(hybrid, 'showsTraffic', true);
		edit(hybrid, 'mapConfiguration', 'hybrid');
		edit(hybrid, 'pointOfInterestFilter', 'exclusion');
		edit(hybrid, 'addCategory', 'evCharger');
		const imagery = update(addObject(doc, parent, 'mapView'));
		edit(imagery, 'mapConfiguration', 'imagery');
		edit(imagery, 'realisticElevation', true);
		const look = xib ? undefined : update(addScene(doc, 'lookAroundViewController'));
		if (look) {
			edit(look, 'navigationEnabled', true);
			edit(look, 'showsRoadLabels', true);
			edit(look, 'pointOfInterestFilter', 'inclusion');
			edit(look, 'addCategory', 'park');
			edit(look, 'pointOfInterestFilter', 'exclusion');
		}
		const archive = work.write('Maps.' + doc.kind, doc.text);
		const written = join(work.dir, 'Saved.' + doc.kind);
		const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--write', written, '--compile',
			join(work.dir, xib ? 'Maps.nib' : 'Maps.storyboardc'), archive]);
		expect(result.code, result.stdout + result.stderr).toBe(0);
		expect(readReport(result.stdout).issues).toEqual([]);
		const saved = openDocument(readFileSync(written, 'utf8'));
		for (const id of [standard, hybrid, imagery, look].filter(Boolean)) {
			expect(mapSettings(saved.objects.get(id)!.el, saved.text)).toEqual(mapSettings(doc.objects.get(id)!.el, doc.text));
		}
		const exported = await capture('xcrun', ['ibtool', '--export', keys, written]);
		expect(exported.code, exported.stdout + exported.stderr).toBe(0);
		const values = parsePlist(exported.stdout)['com.apple.ibtool.document.export'];
		expect(values[standard]).toMatchObject({ [configuration + 'Choice']: 1, [configuration + 'ElevationStyle']: 1,
			ibInspectedStandardMapConfigurationEmphasisStyle: 1, [poi + 'IncludedCategories']: ['Amusement Park', 'ATM'] });
		expect(values[hybrid]).toMatchObject({ [configuration + 'Choice']: 3, ibInspectedHybridMapConfigurationShowsTraffic: true,
			[poi + 'ExcludedCategories']: ['EV Charger'] });
		expect(values[imagery]).toMatchObject({ [configuration + 'Choice']: 2, [configuration + 'ElevationStyle']: 1 });
		if (look) expect(values[look]).toMatchObject({ navigationEnabled: true, showsRoadLabels: true,
			ibInspectedPointOfInterestFilterExcludedCategories: ['Park'] });
	}
}, 30000);
