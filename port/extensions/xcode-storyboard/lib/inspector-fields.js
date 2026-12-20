'use strict';
// Fields whose shape comes from the selected object. The page only sees an id. Every edit looks it up again on
// the current object, so removing a segment or renaming an attribute cannot redirect an outstanding edit.
const { createHash } = require('node:crypto');
const xml = require('./xml');
const { isId } = require('./format');
const { classOf, SIZE_FIELDS, barSelection } = require('./schema');
const { editableReference } = require('./model');
const { menuSections, systemItem } = require('./main-menu');
const { externalObject } = require('./xib');
const { imageFields } = require('./images');
const { textSections } = require('./rich-text');
const { labelFields } = require('./text-sizing');
const { inputFields } = require('./text-input');
const { cellSections } = require('./cell-fields');
const { listInspector } = require('./list-content');
const { layoutSections } = require('./collection-layout');
const { cellSizeFields } = require('./collection-cell');
const { mapSections, MAP_KEYS } = require('./mapkit');
const { buttonCounts } = require('./button-groups');
const { refreshState } = require('./table');
const { itemGroup } = require('./item-counts');
const { viewSlotSection } = require('./view-slots');
const { splitFields } = require('./split-controller');
const { simulatedBarSection } = require('./simulated-bars');
const { SIZE_MODE, appContext, keyboardField, stretching } = require('./view-metrics');
const { layoutFields } = require('./layout-guides');
const { GESTURE_KINDS } = require('./library');
const { gestureKinds, gestureSections, GESTURE_KEYS } = require('./gestures');
const { commandRepairs } = require('./command-repair');
const { alternates, isAlternate } = require('./command-alternates');

const { attr, child, childrenNamed } = xml;
const MAX_REPEATED = 256;
const { symbolSections, WEIGHTS: FONT_WEIGHTS } = require('./preferred-symbol');

const UNDER = {
	accessibilityConfiguration: 'accessibility', traits: 'accessibilityTraits', isElement: 'bool',
	textInputTraits: 'textInputTraits', configuration: 'buttonConfiguration', dataDetectorTypes: 'dataDetectorType',
	configurationBackground: 'backgroundConfiguration', customSize: 'size', freeformSize: 'size',
	autoresizingMask: 'autoresizingMask', contentStretch: 'rect',
	shadowOffset: 'size', titleShadowOffset: 'size', contentOffset: 'size', edgesForExtendedLayout: 'extendedEdge',
	titlePositionAdjustment: 'offsetWrapper', locale: 'locale', webConfiguration: 'wkWebViewConfiguration', preferences: 'wkPreferences',
	blurEffect: 'blurEffect', vibrancyEffect: 'vibrancyEffect',
	date: 'date', minimumDate: 'date', maximumDate: 'date', itemSize: 'size', estimatedItemSize: 'size', headerReferenceSize: 'size', footerReferenceSize: 'size',
};

const byKey = (el, key) => el.kids.find(kid => kid.t === 'e' && attr(kid, 'key') === key);

const PARENT = { isElement: 'accessibilityConfiguration', traits: 'accessibilityConfiguration', preferences: 'webConfiguration', configurationBackground: 'configuration' };
const KEYS = { webConfiguration: 'configuration', configurationBackground: 'background' };
const propertyKey = key => KEYS[key] ?? key;
const keyed = (el, key) => el.kids.find(kid => kid.t === 'e' && kid.name === UNDER[key] && (attr(kid, 'key') === propertyKey(key) || attr(kid, 'key') === undefined));
const hasReference = el => el.attrs.some(a => ['id', 'ref', 'reference', 'target', 'source', 'destination'].includes(a.n));

// A missing container can be created. A reference or competing value at the same key cannot be edited in place.
function checkedContainer(el, key) {
	const tag = UNDER[key];
	const nodes = el.kids.filter(node => node.t === 'e' && (attr(node, 'key') === key ||
		(node.name === tag && attr(node, 'key') === undefined)));
	const holder = nodes[0];
	if (attr(el, key) !== undefined || nodes.length > 1 || (holder && (holder.name !== tag || hasReference(holder)))) return null;
	return holder;
}

// A missing suffix can be inserted. A different or ambiguous value at an existing key cannot.
function pathParent(el, path) {
	for (let index = 0; index < path.length; index++) {
		const [tag, key] = path[index];
		if (attr(el, key) !== undefined) return;
		const matches = el.kids.filter(node => node.t === 'e' && attr(node, 'key') === key);
		if (!matches.length) return { el, index };
		el = matches[0];
		if (matches.length !== 1 || el.name !== tag || hasReference(el)) return;
	}
	return { el, index: path.length };
}

function holderOf(el, field) {
	el = field.source ?? el;
	if (field.path) {
		const parent = pathParent(el, field.path);
		return parent?.index === field.path.length ? parent.el : undefined;
	}
	if (field.under) {
		if (PARENT[field.under]) el = keyed(el, PARENT[field.under]);
		if (field.under === 'blurEffect') el = child(el, 'vibrancyEffect') ?? el;
		return el && keyed(el, field.under);
	}
	if (field.state) {
		return el.kids.find(kid => kid.t === 'e' && kid.name === 'state' && attr(kid, 'key') === field.state);
	}
	return el;
}

function detailFields(el, field) {
	if (field.path && !pathParent(el, field.path)) return [];
	if (field.type !== 'font' && field.type !== 'string') return [field];
	const holder = holderOf(el, field);
	if (field.type === 'string') return imageFields(holder, field);
	if (!holder) return [field];
	const source = byKey(holder, field.key);
	if (!source || hasReference(source) || xml.elements(source).length) return [field];
	if (source.name === 'fontDescription' && ['system', 'boldSystem'].includes(attr(source, 'type')) && !attr(source, 'style') && !attr(source, 'name')) {
		return [field, {
			id: field.id + 'Weight', type: 'enum', label: field.label + ' Weight', values: FONT_WEIGHTS,
			attr: 'weight', source, fontWeight: true, def: attr(source, 'type') === 'boldSystem' ? 'bold' : 'regular',
		}];
	}
	return [field];
}

// The back and collapsed titles belong to a separate keyed button in Interface Builder.
function keyedButtonTitle(doc, entry) {
	const back = entry.tag === 'navigationItem';
	const key = back ? 'backBarButtonItem' : 'representativeItem';
	const field = back ? { id: 'backButtonTitle', type: 'string', label: 'Back Button Title' } :
		{ id: 'collapsedTitle', type: 'string', label: 'Collapsed Title' };
	if (doc.duplicates?.includes(entry.id) || attr(entry.el, key) !== undefined || attr(entry.el, field.id) !== undefined) return;
	const items = xml.elements(entry.el).filter(item => attr(item, 'key') === key);
	if (items.length === 0) return { ...field, newKeyedButton: key };
	const source = items[0];
	const id = attr(source, 'id');
	if (items.length !== 1 || source.name !== 'barButtonItem' || !id || doc.duplicates?.includes(id)) return;
	if (doc.objects.get(id)?.parent !== entry || attr(source, 'systemItem') !== undefined || byKey(source, 'customView')) return;
	if (source.attrs.some(a => ['ref', 'reference', 'source', 'destination', 'target'].includes(a.n))) return;
	const title = xml.elements(source).filter(item => attr(item, 'key') === 'title');
	if (title.length && (title.length !== 1 || attr(source, 'title') !== undefined || title[0].name !== 'string' ||
		hasReference(title[0]) || title[0].kids.some(kid => kid.t !== 't'))) return;
	return { ...field, attr: 'title', source };
}

function segments(el) {
	const holder = child(el, 'segments');
	return holder ? childrenNamed(holder, 'segment') : [];
}

function segmentFields(source, index) {
	const field = (name, label, type, extra) => ({
		id: 'segment' + index + name[0].toUpperCase() + name.slice(1), label, type, source, attr: name, ...extra,
	});
	return { section: 'Segment ' + (index + 1), fields: [
		field('title', 'Title', 'string'),
		field('image', 'Image', 'string'),
		field('enabled', 'Enabled', 'bool'),
		field('width', 'Width', 'number', { def: 0, min: 0 }),
		field('offsetX', 'Offset X', 'number', { under: 'contentOffset', attr: 'width', def: 0 }),
		field('offsetY', 'Offset Y', 'number', { under: 'contentOffset', attr: 'height', def: 0 }),
	] };
}

function editSegments(doc, el, count) {
	const holder = child(el, 'segments');
	const current = segments(el);
	if (count === current.length) return [];
	if (current.length > MAX_REPEATED) throw new Error('Too many segments to resize this control.');
	if (count < current.length) {
		const removed = current.slice(count);
		if (removed.some(item => attr(item, 'id') !== undefined || xml.elements(item).some(kid =>
			!['size', 'imageReference', 'string'].includes(kid.name) || attr(kid, 'id') !== undefined || xml.elements(kid).length))) {
			throw new Error('Cannot remove a segment that holds another object.');
		}
		const edits = removed.flatMap(item => xml.removeElement(doc.xml, item));
		if (Number(attr(el, 'selectedSegmentIndex')) >= count) edits.push(...xml.removeAttr(doc.xml, el, 'selectedSegmentIndex'));
		return edits;
	}
	const kids = Array.from({ length: count - current.length }, (_, i) => ({ name: 'segment', attrs: [['title', 'Segment ' + (current.length + i + 1)]] }));
	if (!holder) return xml.insertChild(doc.xml, el, { name: 'segments', kids });
	const indent = (xml.indentOf(doc.text, holder) ?? '') + '    ';
	const eol = xml.eolOf(doc.text);
	return xml.insertChild(doc.xml, holder, kids.map(spec => xml.render(spec, indent, eol)).join(eol));
}

// Additional scalar values that this IB version saved. Keep the object graph, designer metadata and raw runtime
// attributes out of this path. An existing reference can point to a missing object, hence the name and value checks.
const RESERVED = /^(?:id|key|identifier|ref|reference|type|class|customClass|customModule|customModuleProvider|placeholderIdentifier|sceneMemberID|sceneID|selector|source|target|destination|property|eventType|action|relationship|kind|firstItem|secondItem|object|owner|view|controller|constraint|binding|delegate|dataSource|fixedFrame|misplaced|ambiguous|installed|userDefinedRuntimeAttributes|keyPath|prototype|constructor|catalog|xml\w*|toolsVersion|targetRuntime|version|archiveVersion|objectVersion|documentVersion|scene|resource|mask|variation|frame|canvasLocation|plugin|module|className|outlet|segue|connection)$/i;
const REFERENCE = /(?:ID|Id|Identifier|Reference|Ref|Outlet|Delegate|DataSource|Target|Source|Destination|Selector|Item|Controller|Guide|Label|View|Cell|Constraint|Segue|Object|Connection|Binding|KeyPath|Class|Module|Provider|Action)$/;
const referenceValue = (doc, value) => isId(value) || doc.ids.has(value) || doc.connections.has(value) || doc.constraints.has(value);
const readable = name => name.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase());
const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const scalarType = value => value === 'YES' || value === 'NO' ? 'bool' : number.test(value) && Math.abs(Number(value)) <= 1e9 ? 'number' : /[\n\r]/.test(value) ? 'text' : 'string';
const SPECIAL = new Set([
	'dataMode', 'usesAttributedText', 'modalInPopover', 'placeholderIntrinsicWidth', 'placeholderIntrinsicHeight', 'verifyAmbiguity',
	'contentStretch', 'simulatedAppContext', 'keyboardType', 'interfaceStyle', 'simulatedDestinationMetrics', 'freeformSize',
	'visibleAtLaunch', 'resizesToFullScreen', 'isSystemItem',
]);
const forDisplay = (doc, name, value) => /^[A-Za-z][A-Za-z0-9_-]{0,95}$/.test(name) && !SPECIAL.has(name) && !RESERVED.test(name) && !REFERENCE.test(name) && value.length <= 100000 && !referenceValue(doc, value);

// Only descend into property containers. Subviews, references, variations, runtime attributes and connections
// have separate commands and must never become mutation targets of an extra field.
const CONTAINERS = new Set([...Object.values(UNDER), 'state', 'imageReference', 'point', 'offsetWrapper', 'rect', 'real', 'integer', 'integerWrapper', 'double',
	'navigationBarAppearance', 'toolbarAppearance', 'tabBarAppearance', 'textAttributes']);
const VALUES = new Set(['string', 'color', 'fontDescription', 'inset', 'directionalEdgeInsets']);
function additionalFields(doc, entry, declared, appearanceKey) {
	const fields = [];
	const known = new Map();
	if (entry.tag === 'tableViewCell') known.set(entry.el, new Set(['style', 'contentConfiguration']));
	if (entry.tag === 'collectionView') known.set(entry.el, new Set(['collectionViewLayout', 'cells', 'prototypes', 'sections']));
	if (entry.tag === 'tableView' || entry.tag === 'tableViewSection') known.set(entry.el, new Set(['cells', 'prototypes', 'sections']));
	if (['navigationBar', 'toolbar', 'tabBar'].includes(entry.tag)) known.set(entry.el, new Set(['items']));
	if (entry.tag === 'collectionViewCell' || entry.tag === 'collectionViewFullScreenCell') known.set(entry.el, new Set(['contentView', 'customSize', 'usesContentView']));
	if (entry.tag === 'mapView' || entry.tag === 'lookAroundViewController') known.set(entry.el, new Set(MAP_KEYS));
	// Localize owns both flags. ibtool can reopen a menu command with an input or an image but fails to compile it.
	if (entry.tag === 'command') known.set(entry.el, new Set(['mirroring', 'input', 'image', 'modifierFlags', 'actionName', 'alternates']));
	// ibtool rewrites both colors from the background, losing a distinct foreground.
	if (entry.tag === 'pasteControl') known.set(entry.el, new Set(['baseForegroundColor', 'baseBackgroundColor']));
	if (GESTURE_KINDS.includes(entry.tag)) known.set(entry.el, new Set(GESTURE_KEYS));
	for (const field of declared) {
		const name = field.attr ?? field.key ?? field.childText;
		const el = name && holderOf(entry.el, field);
		if (!el) continue;
		if (!known.has(el)) known.set(el, new Set());
		known.get(el).add(name);
		if (field.fixedKey) known.get(el).add(field.fixedKey);
		if (el.name === 'imageView' && name === 'image') known.get(el).add('catalog');
	}
	const id = path => 'property' + createHash('sha256').update(JSON.stringify([entry.id, entry.tag, ...path])).digest('hex').slice(0, 24);
	const visit = (source, path, prefix) => {
		const names = known.get(source);
		for (const { n, v } of source.attrs) {
			if (fields.length >= 512) return;
			if (source.name === 'accessibilityTraits' && n === 'none') continue;
			if (names?.has(n) || !forDisplay(doc, n, v) || (source.name === 'imageReference' && n === 'image' && known.get(source.parent)?.has(attr(source, 'key')))) continue;
			fields.push({ id: id([...path, n]), label: prefix + readable(n), attr: n, type: scalarType(v), source, additional: true });
		}
		if (path.length >= 3) return;
		const counts = new Map();
		for (const kid of source.kids) {
			if (kid.t !== 'e') continue;
			const key = attr(kid, 'key');
			if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		for (const node of source.kids) {
			if (fields.length >= 512) return;
			if (node.t !== 'e' || hasReference(node)) continue;
			const key = attr(node, 'key');
			if (!key || counts.get(key) !== 1 || !forDisplay(doc, key, '')) continue;
			if (appearanceKey && source === entry.el && node.name === entry.tag + 'Appearance' && key !== appearanceKey) continue;
			const label = prefix + readable(key);
			const next = [...path, node.name + ':' + key];
			if (CONTAINERS.has(node.name)) {
				visit(node, next, label + ' · ');
				continue;
			}
			if (!VALUES.has(node.name) || names?.has(key) || attr(source, key) !== undefined || node.kids.some(kid => kid.t !== 't')) continue;
			if (node.attrs.some(a => a.n !== 'key' && a.n !== 'type' && (RESERVED.test(a.n) || REFERENCE.test(a.n) || referenceValue(doc, a.v)))) continue;
			const field = { id: id(next), label, key, source, additional: true };
			if (node.name === 'string') {
				const content = xml.textOf(doc.xml, node);
				if (content.length > 100000 || referenceValue(doc, content)) continue;
				fields.push({ ...field, type: 'text', childText: key });
			} else if (node.name === 'color' || node.name === 'fontDescription') {
				fields.push({ ...field, type: node.name === 'color' ? 'color' : 'font' });
			} else {
				fields.push({ ...field, type: 'insets', tag: node.name });
			}
		}
	};
	visit(entry.el, [], '');
	if (entry.tag === 'segmentedControl') {
		for (const [index, segment] of segments(entry.el).slice(0, MAX_REPEATED).entries()) {
			if (attr(segment, 'id') === undefined) visit(segment, ['segment:' + index], 'Segment ' + (index + 1) + ' · ');
		}
	}
	return fields;
}

function fieldsOf(tag, doc, entry, selectedBar) {
	const cls = classOf(tag);
	let identity = cls?.identity ?? [];
	let sections = [...(cls?.sections ?? [])];
	if (!entry) return { identity, sections };
	if (entry.scene?.menu && (tag === 'menu' || systemItem(entry))) {
		sections = menuSections(doc, entry, sections);
		if (systemItem(entry) || !sections.length) return { identity, sections };
	}
	if (tag === 'commandAlternate' && !isAlternate(doc, entry)) return { identity: [], sections: [] };
	if (tag === 'command') {
		const items = alternates(doc, entry);
		const repairs = items && commandRepairs(doc, entry);
		if (repairs?.length) sections.push({ section: 'Compatibility', fields: repairs });
		for (const [index, source] of (items ?? []).slice(0, MAX_REPEATED).entries()) {
			if (attr(source, 'id') !== undefined) continue;
			const prefix = 'alternate' + index;
			const fields = classOf('commandAlternate').sections.flatMap(section => section.fields.map(field => ({
				...field, source, id: prefix + field.id[0].toUpperCase() + field.id.slice(1),
			})));
			fields.push({ id: prefix + 'ShowInOutline', type: 'bool', label: 'Show in Outline', source, showAlternate: true, def: false });
			sections.push({ section: 'Alternate ' + (index + 1), fields });
		}
	}
	if (entry.reference) {
		return editableReference(doc, entry) ? { identity, sections } : { identity: [], sections: [] };
	}
	const appearance = barSelection(tag, selectedBar);
	const appearanceKey = selectedBar === undefined ? undefined : appearance?.key;
	if (appearanceKey) sections = sections.filter(section => !section.bar || section.bar.mode === appearance.bar.mode);
	if (appearance?.section) {
		const index = sections.findIndex(section => section.bar?.mode === appearance.bar.mode);
		sections.splice(index + 1, 0, appearance.section);
	}
	if (entry.kind === 'placeholder' && attr(entry.el, 'placeholderIdentifier') === 'IBFilesOwner') {
		identity = classOf('view').identity.slice(0, 4);
	} else if (externalObject(doc, entry)) {
		identity = classOf('view').identity.filter(field => field.id === 'userLabel');
		sections.push({ section: 'External Object', fields: [
			{ id: 'externalIdentifier', label: 'Identifier', type: 'string', required: true, attr: 'placeholderIdentifier' },
		] });
	}
	if (tag === 'keyboardLayoutGuide') {
		const fields = layoutFields(doc, entry);
		if (fields.length) sections.push({ section: 'Keyboard Layout Guide', fields });
	}
	if (GESTURE_KINDS.includes(tag)) {
		if (!gestureKinds(doc).includes(tag)) return { identity, sections: [] };
		sections.push(...gestureSections(doc, entry));
	}
	if (!cls && (entry.kind === 'view' || entry.kind === 'controller')) {
		// A custom IB class may share UIKit fields. Allow only the ones actually present on this object.
		const base = classOf(entry.kind === 'view' ? 'view' : 'viewController');
		const present = field => {
			const source = holderOf(entry.el, field);
			const key = field.key ?? field.childText;
			return source && (field.attr ? attr(source, field.attr) !== undefined : key && byKey(source, key));
		};
		identity = base.identity.filter(present);
		for (const section of base.sections) {
			const fields = section.fields.filter(present);
			if (fields.length) sections.push({ section: section.section, fields });
		}
	}
	if (tag === 'pasteControl') {
		const target = require('./connection-fields').pasteTargetField(doc, entry);
		if (target) sections[0] = { ...sections[0], fields: [target, ...sections[0].fields] };
	}
	if (tag === 'tableViewController') {
		const refresh = refreshState(doc, entry);
		if (refresh) {
			const { control } = refresh;
			const fields = [{ id: 'refreshing', label: 'Refreshing', type: 'bool', def: Boolean(control), refresh,
				reason: control ? 'Turning this off removes the control and its connections.' : undefined }];
			if (control) fields.push({ id: 'refreshTitle', label: 'Title', type: 'string', attr: 'title', source: control.el });
			sections.splice(1, 0, { section: 'Refresh Control', fields });
		}
	}
	if (tag === 'splitViewController') sections[0] = { ...sections[0], fields: [...splitFields(doc, entry), ...sections[0].fields] };
	const metricsOwner = doc.supported && (doc.kind === 'xib' ? !entry.parent && doc.topLevel.includes(entry) : entry.scene?.controller === entry);
	if (tag === 'window') {
		const window = sections[0];
		sections[0] = { ...window, fields: window.fields.filter(field => doc.kind === 'xib' && metricsOwner &&
			[undefined, 'YES', 'NO'].includes(attr(entry.el, field.attr)) && !byKey(entry.el, field.attr)) };
	}
	const view = entry.kind === 'view' && cls?.sections.includes(classOf('view').sections[0]);
	if (view && doc.supported) {
		const context = appContext(entry.el);
		if (context) identity = [...identity, context];
		const rect = checkedContainer(entry.el, 'contentStretch');
		if (rect === undefined || (rect && attr(rect, 'key') === 'contentStretch' && !xml.elements(rect).length)) sections.push(stretching(rect));
		if (metricsOwner) sections.push({ section: 'Simulated Metrics', fields: [SIZE_MODE] });
	}
	if (entry.kind === 'controller' && cls) {
		const rootView = byKey(entry.el, 'view') || entry.connections.some(c => c.kind === 'outlet' && c.property === 'view');
		if (!metricsOwner) sections = sections.filter(section => !section.fields.includes(SIZE_MODE));
		sections = sections.map(section => ({ ...section, fields: section.fields.filter(field => {
			if (field.id === 'nibName') return !rootView || attr(entry.el, 'nibName') !== undefined;
			if (field.contentAxis) return !!byKey(entry.el, 'contentSizeForViewInPopover');
			return true;
		}) }));
		const keyboard = metricsOwner && keyboardField(doc, entry);
		const metrics = keyboard && sections.find(section => section.fields.includes(SIZE_MODE));
		if (metrics) metrics.fields.push(keyboard);
	}
	if (entry.tag === 'segmentedControl') {
		const items = segments(entry.el);
		sections.splice(1, 0, ...items.slice(0, MAX_REPEATED).map(segmentFields));
	}
	const group = itemGroup(doc, entry);
	if (group) {
		const { id, label, count } = group;
		const field = { id, label, type: 'int', itemGroup: group, min: count, max: count + 64, def: count };
		sections[0] = { ...sections[0], fields: [field, ...sections[0].fields] };
	}
	if (['collectionView', 'collectionViewFlowLayout', 'collectionViewFullScreenLayout', 'collectionViewLayout'].includes(tag)) layoutSections(doc, entry, sections);
	if (tag === 'collectionViewCell') cellSizeFields(doc, entry, sections);
	if (tag === 'mapView' || tag === 'lookAroundViewController') mapSections(doc, entry, sections);
	if (tag === 'imageView' || tag === 'button') sections.splice(1, 0, ...symbolSections(entry));
	if (entry.tag === 'tableViewCell') {
		const list = listInspector(doc, entry);
		if (list) {
			const fields = sections[0].fields.flatMap(field => field.id === 'style' ? list.style ?? [] : field);
			sections[0] = { ...sections[0], fields };
		}
		sections.splice(1, 0, ...(list?.sections ?? cellSections(doc, entry)));
	}
	if (metricsOwner && (view || entry.kind === 'controller')) {
		const bars = simulatedBarSection(doc, entry);
		if (bars) sections.push(bars);
	}
	if (['navigationItem', 'barButtonItemGroup'].includes(entry.tag) && doc.platform === 'ios') {
		const title = keyedButtonTitle(doc, entry);
		if (title) sections[0] = { ...sections[0], fields: [...sections[0].fields, title] };
	}
	if (entry.tag === 'barButtonItem' && entry.parent?.tag === 'navigationItem') {
		const fields = sections[0].fields.map(field => field.id === 'style' ? { ...field, values: ['bordered', 'done'] } : field);
		sections[0] = { ...sections[0], fields };
	}
	if (entry.tag === 'navigationItem' || entry.kind === 'controller') {
		const fields = buttonCounts(doc, entry);
		if (fields.length) sections.splice(1, 0, { section: 'Bar Buttons', fields });
	}
	const slots = viewSlotSection(doc, entry);
	if (slots) sections.splice(1, 0, slots);
	for (const [index, section] of sections.entries()) {
		const fields = section.inputTraits ? inputFields(entry.el, section.fields, checkedContainer(entry.el, 'textInputTraits')) :
			section.fields.flatMap(field => detailFields(entry.el, field));
		if (fields.length !== section.fields.length || fields.some((field, i) => field !== section.fields[i])) sections[index] = { ...section, fields };
	}
	if (entry.kind !== 'guide' && entry.kind !== 'placeholder') {
		const declared = [...identity, ...sections.flatMap(section => section.fields), ...SIZE_FIELDS];
		if (tag === 'label') sections[0] = { ...sections[0], fields: labelFields(entry.el, sections[0].fields, doc.platform === 'tvos') };
		if (attr(doc.root, 'useAutolayout') === 'YES' && declared.some(field => field.manualLayout)) {
			sections = sections.map(section => ({ ...section, fields: section.fields.filter(field => !field.manualLayout) }));
		}
		// Keep the excluded keys declared so an existing iOS attribute cannot reappear as an extra tvOS field.
		if (doc.platform === 'tvos') {
			// IB interprets a missing editable flag as YES even on tvOS. Keep the field until it can be turned off.
			const readOnly = tag === 'textView' && attr(entry.el, 'editable') === 'NO';
			sections = sections.map(section => ({ ...section, fields: section.fields.filter(field =>
				!field.iosOnly && !(readOnly && field.id === 'editable')) }));
		} else if (declared.some(field => field.tvOnly)) {
			sections = sections.map(section => ({ ...section, fields: section.fields.filter(field => !field.tvOnly) }));
		}
		sections = sections.flatMap(section => textSections(entry.el, section, holderOf));
		const actual = additionalFields(doc, entry, declared, appearanceKey);
		if (actual.length) sections.push({ section: 'Additional Properties', fields: actual });
		if (tag === 'pageViewController' && attr(entry.el, 'transitionStyle') !== 'scroll') {
			sections = sections.map(section => ({ ...section, fields: section.fields.filter(field => field.id !== 'pageSpacing') }));
		}
	}
	return { identity, sections, bar: appearance?.bar };
}

module.exports = { fieldsOf, segments, editSegments, referenceValue, UNDER, PARENT, byKey, keyed, propertyKey, holderOf, pathParent, checkedContainer, FONT_WEIGHTS };
