'use strict';
// IB reads the legacy mapType only when preferredConfiguration is absent. A Look Around
// controller owns the same pointOfInterestFilter directly, without a map configuration.
const xml = require('./xml');
const { attr, elements } = xml;
const CONFIGURATION = 'preferredConfiguration';
const FILTER = 'pointOfInterestFilter';
const MODES = { standard: 'standardMapConfiguration', imagery: 'imageryMapConfiguration', hybrid: 'hybridMapConfiguration' };
const LEGACY = { standard: 'standard', satellite: 'imagery', satelliteFlyover: 'imagery', hybrid: 'hybrid', hybridFlyover: 'hybrid', mutedStandard: 'standard' };
const MAP_KEYS = [CONFIGURATION, FILTER, 'mapType', 'showsTraffic', 'showsBuildings'];
const GROUPS = { inclusion: 'includedCategories', exclusion: 'excludedCategories' };
// IBMKMapView.inspector and IBMKLookAroundViewController.inspector share this vocabulary.
// Unlike UIKit constants, the XML names start with a lowercase letter (including ATM and EV).
const CATEGORIES = [
	'airport', 'amusementPark', 'aquarium', 'atm', 'bakery', 'bank', 'beach', 'brewery', 'cafe', 'campground',
	'carRental', 'evCharger', 'fireStation', 'fitnessCenter', 'foodMarket', 'gasStation', 'hospital', 'hotel',
	'laundry', 'library', 'marina', 'movieTheater', 'museum', 'nationalPark', 'nightlife', 'park', 'parking',
	'pharmacy', 'playground', 'police', 'postOffice', 'publicTransport', 'religiousSite', 'restaurant', 'restroom',
	'school', 'stadium', 'store', 'theater', 'university', 'winery', 'zoo',
];
const LABELS = { atm: 'ATM', evCharger: 'EV Charger' };
const referenced = node => node.attrs.some(a => ['id', 'ref', 'reference', 'source', 'target', 'destination'].includes(a.n));

function property(el, key, tags) {
	if (attr(el, key) !== undefined) return null;
	const matches = elements(el).filter(node => attr(node, 'key') === key || tags.includes(node.name));
	const node = matches[0];
	if (matches.length > 1 || (node && (!tags.includes(node.name) || attr(node, 'key') !== key || referenced(node)))) return null;
	return node;
}

function archive(el, source) {
	const look = el.name === 'lookAroundViewController';
	if (!look && el.name !== 'mapView') return;
	const config = look ? undefined : property(el, CONFIGURATION, Object.values(MODES));
	const type = attr(el, 'mapType') ?? 'standard';
	if (config === null || (!config && !Object.hasOwn(LEGACY, type))) return;
	const owner = config ?? el;
	if (!look) {
		if (elements(owner).some(node => ['mapType', 'showsTraffic', 'showsBuildings', 'elevationStyle', 'emphasisStyle'].includes(attr(node, 'key')))) return;
		if (![undefined, 'YES', 'NO'].includes(attr(owner, 'showsTraffic'))) return;
		if (config && (![undefined, 'flat', 'realistic'].includes(attr(config, 'elevationStyle')) ||
			![undefined, 'default', 'muted'].includes(attr(config, 'emphasisStyle')))) return;
		if (!config && ![undefined, 'YES', 'NO'].includes(attr(owner, 'showsBuildings'))) return;
	}
	const configuration = config ? Object.keys(MODES).find(key => MODES[key] === config.name) : LEGACY[type];
	const realistic = config ? attr(config, 'elevationStyle') === 'realistic' : type.endsWith('Flyover');
	const muted = config ? attr(config, 'emphasisStyle') === 'muted' : type === 'mutedStandard';
	const showsTraffic = configuration !== 'imagery' && attr(owner, 'showsTraffic') === 'YES';
	const filter = property(owner, FILTER, [FILTER]);
	if (filter === null || (filter && !(look || config))) return;
	const lists = filter ? elements(filter) : [];
	const list = lists[0];
	const mode = list ? Object.keys(GROUPS).find(key => GROUPS[key] === list.name) : 'none';
	if (!mode || lists.length > 1 || (list && referenced(list))) return;
	const items = list ? elements(list) : [];
	const categories = [];
	if (items.length > 128) return;
	for (const item of items) {
		if (item.name !== 'string' || item.attrs.length || item.kids.some(k => k.t !== 't') || item.e - item.s > 128) return;
		if (!source) continue;
		const name = xml.textOf({ text: source }, item);
		if (!/^[a-z][A-Za-z0-9]{0,47}$/.test(name) || categories.includes(name)) return;
		categories.push(name);
	}
	return { config, owner, filter, list, items, look, settings: { configuration, realistic, muted, showsTraffic, filter: mode, categories } };
}

function mapSettings(el, source) {
	return archive(el, source)?.settings;
}

function mapSections(doc, entry, sections) {
	const first = sections[0];
	const common = first.fields.filter(field => !MAP_KEYS.includes(field.id));
	sections[0] = { ...first, fields: common };
	if (!doc.supported || doc.launchScreen || doc.duplicates?.includes(entry.id) || doc.objects.get(entry.id) !== entry ||
		doc.connections.has(entry.id) || doc.constraints.has(entry.id)) return;
	const data = archive(entry.el, doc.text);
	if (!data) return;
	const { configuration, realistic, muted, showsTraffic, filter, categories } = data.settings;
	const choice = (id, label, def, values, labels) => ({ id, label, def, values, labels, type: 'enum', required: true, mapField: data });
	const flag = (id, label, def) => ({ id, label, def, type: 'bool', mapField: data });
	if (!data.look) {
		const fields = [
			choice('mapConfiguration', 'Configuration', configuration, Object.keys(MODES)),
			flag('realisticElevation', 'Realistic Elevation', realistic),
		];
		if (configuration === 'standard') fields.push(flag('mutedEmphasis', 'Muted Emphasis', muted));
		if (configuration !== 'imagery' || attr(data.owner, 'showsTraffic') === 'YES') {
			fields.push(flag('showsTraffic', 'Traffic', showsTraffic || attr(data.owner, 'showsTraffic') === 'YES'));
		}
		sections[0] = { ...first, fields: [...fields, ...common] };
		if (!data.config) {
			const legacy = first.fields.filter(f => ['mapType', 'showsBuildings'].includes(f.id)).map(f => f.id === 'mapType' ?
				{ ...f, mapField: data, def: attr(entry.el, f.id) ?? 'standard' } : f);
			sections.splice(1, 0, { section: 'Legacy Map Settings', fields: legacy });
		}
	}
	if (configuration === 'imagery') return;
	const fields = [choice(FILTER, 'Filter', filter, ['none', ...Object.keys(GROUPS)])];
	if (filter !== 'none') {
		const remaining = CATEGORIES.filter(name => !categories.includes(name));
		categories.forEach((name, index) => {
			const id = 'category' + name[0].toUpperCase() + name.slice(1);
			const label = (filter === 'inclusion' ? 'Include ' : 'Exclude ') + (index + 1);
			const known = CATEGORIES.includes(name);
			const field = choice(id, label, name, known ? [name, ...remaining, 'remove'] : [name], known ? LABELS : { [name]: name });
			if (!known) Object.assign(field, { disabled: true, reason: 'This category is not recognized by Interface Builder.' });
			fields.push({ ...field, category: index });
		});
		if (remaining.length) fields.push(choice('addCategory', 'Add Category', '', ['', ...remaining], { ...LABELS, '': 'Choose Category' }));
	}
	sections.splice(1, 0, { section: 'Point of Interest', fields });
}

function rename(node, name) {
	const replace = start => ({ start, end: start + node.name.length, text: name });
	return node.self ? [replace(node.s + 1)] : [replace(node.s + 1), replace(node.cs + 2)];
}

function changeMode(doc, data, mode) {
	const { config, filter, settings } = data;
	if (!Object.hasOwn(MODES, mode)) throw new Error('Choose a map configuration.');
	if (mode !== 'standard' && settings.muted) throw new Error('Turn off Muted Emphasis before changing the configuration.');
	if (mode === 'imagery' && settings.showsTraffic) throw new Error('Turn off Traffic before choosing Imagery.');
	if (mode === 'imagery' && filter) throw new Error('Set the point of interest Filter to None before choosing Imagery.');
	if (config) {
		if (config.attrs.some(a => !['key', 'elevationStyle', 'emphasisStyle', 'showsTraffic'].includes(a.n)) ||
			elements(config).some(k => k !== filter)) throw new Error('Review the additional map configuration properties in XML before switching.');
		const edits = rename(config, MODES[mode]);
		if (mode !== 'standard') edits.push(...xml.removeAttr(doc.xml, config, 'emphasisStyle'));
		if (mode === 'imagery') edits.push(...xml.removeAttr(doc.xml, config, 'showsTraffic'));
		return edits;
	}
}

// IB drops the three legacy attributes as soon as a preferred configuration exists.
function upgrade(doc, el, settings, addChild, filter) {
	if (attr(el, 'showsBuildings') === 'YES') throw new Error('Turn off Buildings before upgrading this legacy map.');
	const attrs = [['key', CONFIGURATION]];
	if (settings.realistic) attrs.push(['elevationStyle', 'realistic']);
	if (settings.muted) attrs.push(['emphasisStyle', 'muted']);
	if (settings.showsTraffic) attrs.push(['showsTraffic', 'YES']);
	const edits = ['mapType', 'showsTraffic', 'showsBuildings'].flatMap(name => xml.removeAttr(doc.xml, el, name));
	return [...edits, ...addChild(doc, el, { name: MODES[settings.configuration], attrs, kids: filter ? [filter] : [] })];
}

function editFilter(doc, data, value, addChild) {
	const { filter, list, settings, look, config, owner } = data;
	if (value === 'none') {
		if (!filter) return [];
		if (settings.categories.length) throw new Error('Remove the selected categories before clearing this filter.');
		const extra = (node, allow) => node.kids.some(k => k !== allow && (k.t !== 't' || doc.text.slice(k.s, k.e).trim()));
		if (filter.attrs.length !== 1 || extra(filter, list) || (list && (list.attrs.length || extra(list)))) {
			throw new Error('Review the additional filter metadata in XML before clearing it.');
		}
		return xml.removeElement(doc.xml, filter);
	}
	if (!Object.hasOwn(GROUPS, value)) throw new Error('Choose a point of interest filter.');
	if (list) return rename(list, GROUPS[value]);
	const group = { name: GROUPS[value] };
	if (filter) return addChild(doc, filter, group);
	const spec = { name: FILTER, attrs: [['key', FILTER]], kids: [group] };
	return look || config ? addChild(doc, owner, spec) : upgrade(doc, owner, settings, addChild, spec);
}

function editMap(doc, entry, field, value, addChild) {
	const data = field.mapField;
	const { config, list, items, settings, owner } = data;
	if (field.id === FILTER) return editFilter(doc, data, value, addChild);
	if (field.id === 'mapType') {
		if (LEGACY[value] === 'imagery' && settings.showsTraffic) throw new Error('Turn off Traffic before choosing a satellite map.');
		return value ? xml.setAttr(doc.xml, owner, field.id, value) : xml.removeAttr(doc.xml, owner, field.id);
	}
	if (field.id === 'mapConfiguration') {
		return changeMode(doc, data, value) ?? upgrade(doc, owner, { ...settings, configuration: value }, addChild);
	}
	if (field.id === 'addCategory' || field.category !== undefined) {
		const item = items[field.category];
		if (!list || field.disabled) throw new Error('Review this category in XML.');
		if (item && value === 'remove') return xml.removeElement(doc.xml, item);
		if (!CATEGORIES.includes(value) || settings.categories.includes(value)) throw new Error('Choose a new category from the list.');
		return item ? [{ start: item.oe, end: item.cs, text: value }] : addChild(doc, list, { name: 'string', text: value });
	}
	const on = value === 'YES';
	if (field.id === 'showsTraffic') {
		return on ? xml.setAttr(doc.xml, owner, field.id, value) : xml.removeAttr(doc.xml, owner, field.id);
	}
	const elevation = field.id === 'realisticElevation';
	if (!config) return upgrade(doc, entry.el, { ...settings, [elevation ? 'realistic' : 'muted']: on }, addChild);
	const key = elevation ? 'elevationStyle' : 'emphasisStyle';
	return on ? xml.setAttr(doc.xml, config, key, elevation ? 'realistic' : 'muted') : xml.removeAttr(doc.xml, config, key);
}

module.exports = { mapSections, mapSettings, editMap, MAP_KEYS };
