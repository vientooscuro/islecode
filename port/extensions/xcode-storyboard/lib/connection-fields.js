'use strict';
// Inspector fields and lossless edits for existing Interface Builder connections. The webview sends a field id;
// valid destinations, XML attribute names and value domains always come from the current parsed document.
const xml = require('./xml');
const { editableReference } = require('./model');
const { nameOf, constraintLabel } = require('./outline');

const TOUCH = ['touchUpInside', 'touchDown', 'touchDownRepeat', 'touchDragInside', 'touchDragOutside', 'touchDragEnter', 'touchDragExit', 'touchUpOutside', 'touchCancel'];
const EDITING = ['editingChanged', 'editingDidBegin', 'editingDidEnd', 'editingDidEndOnExit'];
const VALUE_CONTROLS = new Set(['switch', 'slider', 'stepper', 'segmentedControl', 'pageControl', 'datePicker', 'refreshControl', 'colorWell']);
const POPOVER = 'popoverPresentation';
const VIEW = 'popoverAnchorView';
const BAR = 'popoverAnchorBarButtonItem';
const ARROWS = 'popoverArrowDirection';
const SIDES = ['up', 'down', 'left', 'right'];
const PRESENTATION = 'modalPresentationStyle';
const TRANSITION = 'modalTransitionStyle';
const isModal = kind => kind === 'presentation' || kind === 'modal';
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(id);
const read = (connection, key) => xml.attr(connection.el, key) ?? '';

// First choice doubles as the default for a new action. Gesture recognizers and bar items have no UIControl event.
function actionEvents(owner) {
	const tag = owner?.tag;
	const editing = tag === 'textField' || tag === 'control';
	if (!editing && !['button', 'pasteControl', 'clLocationButton'].includes(tag) && !VALUE_CONTROLS.has(tag)) return [];
	const events = [...TOUCH, 'primaryActionTriggered', 'valueChanged', ...(editing ? EDITING : [])];
	const first = tag === 'textField' ? 'editingChanged' : VALUE_CONTROLS.has(tag) ? 'valueChanged' : 'touchUpInside';
	return [first, ...events.filter(event => event !== first)];
}

function popoverAnchor(owner) {
	if (owner?.kind === 'controller') owner = owner.children.find(entry => entry.kind === 'view' && xml.attr(entry.el, 'key') === 'view');
	if (!validId(owner?.id)) return;
	if (owner.tag === 'barButtonItem') return [BAR, owner.id];
	if (owner.kind === 'view') return [VIEW, owner.id];
}

// The parsed document is immutable. Share its target lists across the inspector's incoming and outgoing rows.
const indexes = new WeakMap();
function references(doc) {
	if (indexes.has(doc)) return indexes.get(doc);
	const duplicates = new Set(doc.duplicates);
	// Object lookup keeps the first id. Connection and constraint maps keep the last.
	for (const owner of doc.objects.values()) {
		for (const c of owner.connections) {
			if (c.id && (doc.connections.get(c.id) !== c || doc.objects.has(c.id) || doc.constraints.has(c.id))) duplicates.add(c.id);
		}
		for (const c of owner.constraints) {
			if (c.id && (doc.constraints.get(c.id) !== c || doc.objects.has(c.id))) duplicates.add(c.id);
		}
	}
	const scenes = new Map();
	const controllers = [];
	const sceneOf = scene => {
		if (!scenes.has(scene)) scenes.set(scene, { outlets: [], actions: [], anchors: [] });
		return scenes.get(scene);
	};
	const choice = (value, name) => Object.freeze({ value, label: (typeof name === 'string' ? name.slice(0, 120) : 'Object') + ' (' + value + ')' });
	for (const entry of doc.objects.values()) {
		if (!validId(entry.id) || duplicates.has(entry.id) || entry.tag === 'exit') continue;
		const placeholder = xml.attr(entry.el, 'placeholderIdentifier');
		if (placeholder && !['IBFilesOwner', 'IBFirstResponder'].includes(placeholder)) continue;
		const item = choice(entry.id, nameOf(entry));
		const targets = sceneOf(entry.scene);
		if (entry.kind === 'controller' && entry.scene && !entry.parent && (!entry.reference || editableReference(doc, entry))) controllers.push(item);
		if (entry.reference) continue;
		if (entry.kind === 'view' || entry.tag === 'barButtonItem') targets.anchors.push(item);
		if (entry.kind !== 'guide') targets.actions.push(item);
		if (placeholder !== 'IBFirstResponder') targets.outlets.push(item);
	}
	for (const c of doc.constraints.values()) {
		if (validId(c.id) && !duplicates.has(c.id)) sceneOf(c.owner.scene).outlets.push(choice(c.id, constraintLabel(doc, c)));
	}
	const result = { controllers, sceneOf, duplicates };
	indexes.set(doc, result);
	return result;
}

const RELATIONSHIPS = {
	navigationController: { rootViewController: 'Root View Controller' },
	tabBarController: { viewControllers: 'View Controllers' },
	splitViewController: {
		masterViewController: 'Primary', detailViewController: 'Secondary',
		supplementaryViewController: 'Supplementary', compactViewController: 'Compact',
	},
	containerView: { embed: 'Embed' },
};
const isRelationship = role => typeof role === 'string' && role !== 'embed' && Object.values(RELATIONSHIPS).some(roles => Object.hasOwn(roles, role));
const slot = c => c.segueKind === 'embed' ? 'embed' : c.kind === 'relationship' ? c.relationship : undefined;

// UIKit containment is a tree. A container view's embed belongs to its scene's controller,
// including when the view sits several levels below that controller.
function relationships(doc, owner, replacing) {
	if (!Object.hasOwn(RELATIONSHIPS, owner.tag) || doc.kind !== 'storyboard' || !doc.supported || doc.launchScreen) return;
	const controller = owner.scene?.controller;
	if (!controller || (owner !== controller && owner.tag !== 'containerView') || xml.childrenNamed(owner.el, 'connections').length > 1) return;
	const { controllers, duplicates } = references(doc);
	if (duplicates.has(owner.id) || duplicates.has(controller.id)) return;
	const roles = Object.entries(RELATIONSHIPS[owner.tag])
		.filter(([key]) => key === 'viewControllers' || !owner.connections.some(c => c !== replacing && slot(c) === key))
		.map(([value, label]) => ({ value, label }));
	if (!roles.length) return;
	const parents = new Map();
	for (const link of doc.connections.values()) {
		if (link === replacing || !slot(link)) continue;
		let sources = parents.get(link.destination);
		if (!sources) parents.set(link.destination, sources = []);
		sources.push(link.owner.scene?.controller?.id);
	}
	const forbidden = new Set();
	const pending = [controller.id];
	while (pending.length) {
		const id = pending.pop();
		if (forbidden.has(id)) continue;
		forbidden.add(id);
		for (const parent of parents.get(id) ?? []) pending.push(parent);
	}
	const choices = controllers.filter(({ value }) => value !== doc.initialViewController && !parents.has(value) && !forbidden.has(value));
	return { roles, choices };
}

function pasteTargets(doc, entry) {
	return references(doc).sceneOf(entry.scene).outlets.filter(({ value }) => {
		const item = doc.objects.get(value);
		return item && item !== entry && (item.kind === 'view' || item.kind === 'controller' ||
			xml.attr(item.el, 'placeholderIdentifier') === 'IBFilesOwner' || item.tag === 'customObject');
	});
}

function pasteTargetField(doc, entry) {
	if (!doc.supported || doc.platform !== 'ios' || doc.launchScreen || !validId(entry.id) ||
		references(doc).duplicates.has(entry.id) || xml.childrenNamed(entry.el, 'connections').length > 1) return;
	const outlets = entry.connections.filter(c => c.property === 'target');
	const current = outlets[0];
	if (outlets.length > 1 || current && (current.kind !== 'outlet' || !validId(current.id) ||
		doc.connections.get(current.id) !== current || references(doc).duplicates.has(current.id))) return;
	const choices = pasteTargets(doc, entry);
	const labels = Object.fromEntries(choices.map(({ value, label }) => [value, label]));
	const values = choices.map(item => item.value);
	if (current && !values.includes(current.destination)) return;
	return { id: 'pasteTarget', type: 'enum', label: 'Target', labels: { ...labels, '': 'None' }, values: ['', ...values],
		required: true, pasteTarget: true, link: current?.id, def: current?.destination ?? '' };
}

function editPasteTarget(doc, entry, field, value) {
	if (field.link) return value ? setConnection(doc, field.link, 'destination', value) : require('./edit').removeConnection(doc, field.link);
	if (!value) return [];
	const { connectionElement, addConnectionEdits } = require('./codeconn');
	const { owner, spec } = connectionElement(doc, 'outlet', { source: value, controller: entry.id, name: 'target' });
	return addConnectionEdits(doc, owner, spec);
}

function connectionFields(doc, id) {
	const c = doc.connections.get(id);
	if (!c || !validId(id) || !doc.supported || doc.launchScreen || xml.attr(doc.root, 'launchScreen') === 'YES') return [];
	const { controllers, sceneOf, duplicates } = references(doc);
	if (duplicates.has(id) || duplicates.has(c.owner.id)) return [];
	const fields = [];
	const text = (id, label) => fields.push({ id, label, type: 'string', value: read(c, id) });
	const list = (id, label, values) => fields.push({ id, label, type: 'enum', values, value: read(c, id) });
	const target = (choices, id = 'destination', label = 'Destination', value = c.destination) => {
		fields.push({ id, label, type: 'enum', value: value ?? '', values: choices.map(item => item.value), choices: choices.slice() });
	};
	if (c.kind === 'action') {
		text('selector', 'Selector');
		target(sceneOf(c.owner.scene).actions);
		const events = actionEvents(c.owner);
		if (events.length && EDITING.includes(c.eventType) && !events.includes(c.eventType)) events.push(c.eventType);
		if (events.length) list('eventType', 'Event', events);
	} else if (c.kind === 'outlet' || c.kind === 'outletCollection') {
		text('property', 'Property');
		target(c.owner.tag === 'pasteControl' && c.property === 'target' ? pasteTargets(doc, c.owner) : sceneOf(c.owner.scene).outlets);
	} else if (c.el.name === 'segue') {
		const kind = c.segueKind;
		const tv = doc.platform === 'tvos';
		text('identifier', 'Identifier');
		if (kind === 'relationship' || kind === 'embed') {
			const options = relationships(doc, c.owner, c);
			if (options?.roles.some(role => role.value === slot(c))) target(options.choices);
			return fields;
		}
		const kinds = ['show', 'showDetail', 'presentation', ...(tv ? [] : [POPOVER]), 'custom'];
		if (['modal', 'push'].includes(kind)) kinds.push(kind);
		if (kind !== 'unwind' && !kinds.includes(kind)) return fields;
		fields.push({ id: 'animates', label: 'Animated', type: 'bool', value: read(c, 'animates') !== 'NO' });
		if (kind === 'unwind') return fields;
		list('kind', 'Kind', kinds);
		target(controllers.filter(item => doc.objects.get(item.value).scene !== c.owner.scene));
		if (isModal(kind)) {
			list(PRESENTATION, 'Presentation', ['automatic', 'fullScreen', 'currentContext', 'custom', 'overFullScreen', 'overCurrentContext', ...(tv ? ['blurOverFullScreen'] : ['pageSheet', 'formSheet'])]);
			list(TRANSITION, 'Transition', ['coverVertical', 'crossDissolve', ...(tv ? [] : ['flipHorizontal', 'partialCurl'])]);
		} else if (kind === POPOVER) {
			target(sceneOf(c.owner.scene).anchors, 'popoverAnchor', 'Anchor', read(c, BAR) || read(c, VIEW));
			const arrows = xml.child(c.el, ARROWS);
			for (const side of SIDES) {
				const label = side[0].toUpperCase() + side.slice(1);
				fields.push({ id: 'arrow' + label, label: 'Arrow ' + label, type: 'bool', value: !!arrows && xml.attr(arrows, side) === 'YES' });
			}
		}
		text('customClass', 'Custom Class');
		if (read(c, 'customClass')) text('customModule', 'Module');
	}
	return fields;
}

function validateText(c, field, value) {
	const { validClass, validIdent, validSelector } = require('./codeconn');
	if (field === 'identifier' && (value.length > 256 || (value && !value.trim()) || /[\x00-\x1f\ud800-\udfff\ufffe\uffff]/u.test(value))) {
		throw new Error('Use a segue identifier of up to 256 printable characters.');
	}
	if (field === 'property' && !validIdent(value)) throw new Error('Enter a valid outlet property name.');
	if (field === 'selector' && (!validSelector(value) || value.split(':').length > 3)) throw new Error('Enter an action selector with up to two arguments.');
	if (field === 'customClass') {
		if (!value && c.segueKind === 'custom') throw new Error('A custom segue requires a class.');
		if (value && !validClass(value)) throw new Error('Enter a valid class name.');
	}
	if (field === 'customModule' && value && !validIdent(value)) throw new Error('Enter a valid module name.');
}

function checkBinding(c, field, value) {
	const next = key => key === field ? value : read(c, key);
	for (const other of c.owner.connections) {
		if (other === c) continue;
		if (c.kind === 'action' && other.kind === 'action' && ['selector', 'eventType', 'destination'].every(key => read(other, key) === next(key))) {
			throw new Error('This action is already connected.');
		}
		if (['outlet', 'outletCollection'].includes(c.kind) && ['outlet', 'outletCollection'].includes(other.kind) && other.property === next('property')) {
			if (other.kind === 'outlet' || c.kind === 'outlet' || other.destination === next('destination')) throw new Error('This outlet is already connected.');
		}
	}
}

function changeAnchor(doc, c, anchor) {
	if (!anchor || !references(doc).sceneOf(c.owner.scene).anchors.some(item => item.value === anchor[1])) {
		throw new Error('A popover needs a view or a bar button item in its source scene.');
	}
	const [name, id] = anchor;
	return [...xml.removeAttr(doc.xml, c.el, name === VIEW ? BAR : VIEW), ...xml.setAttr(doc.xml, c.el, name, id)];
}

function changeKind(doc, c, kind) {
	if (kind === 'custom' && !validCustomClass(c)) throw new Error('Set Custom Class before choosing a custom segue.');
	const edits = xml.setAttr(doc.xml, c.el, 'kind', kind);
	if (isModal(c.segueKind) && !isModal(kind)) {
		for (const key of [PRESENTATION, TRANSITION]) edits.push(...xml.removeAttr(doc.xml, c.el, key));
	}
	const arrows = xml.child(c.el, ARROWS);
	if (kind === POPOVER) {
		edits.push(...changeAnchor(doc, c, popoverAnchor(c.owner)));
		if (!arrows) edits.push(...xml.insertChild(doc.xml, c.el, { name: ARROWS, attrs: [['key', ARROWS], ...SIDES.map(side => [side, 'YES'])] }));
	} else if (c.segueKind === POPOVER) {
		for (const key of [VIEW, BAR]) edits.push(...xml.removeAttr(doc.xml, c.el, key));
		if (arrows) edits.push(...xml.removeElement(doc.xml, arrows));
	}
	return edits;
}

function validCustomClass(c) {
	return require('./codeconn').validClass(read(c, 'customClass'));
}

function setConnection(doc, id, field, value) {
	const spec = connectionFields(doc, id).find(item => item.id === field);
	if (!spec) throw new Error('This connection field is no longer editable.');
	const c = doc.connections.get(id);
	if (typeof value !== (spec.type === 'bool' ? 'boolean' : 'string')) throw new Error('The connection value has the wrong type.');
	if (value === spec.value) return [];
	if (spec.type === 'enum' && !spec.values.includes(value) && !(value === '' && [PRESENTATION, TRANSITION].includes(field))) {
		throw new Error('Choose a valid ' + spec.label.toLowerCase() + ' for this connection.');
	}
	if (spec.type === 'string') validateText(c, field, value);
	if (c.el.name !== 'segue') checkBinding(c, field, value);
	if (field === 'kind') return changeKind(doc, c, value);
	if (field === 'popoverAnchor') return changeAnchor(doc, c, popoverAnchor(doc.objects.get(value)));
	if (field.startsWith('arrow')) {
		const side = field.slice(5).toLowerCase();
		const arrows = xml.child(c.el, ARROWS);
		if (!arrows) return xml.insertChild(doc.xml, c.el, { name: ARROWS, attrs: [['key', ARROWS], [side, 'YES']] });
		return value ? xml.setAttr(doc.xml, arrows, side, 'YES') : xml.removeAttr(doc.xml, arrows, side);
	}
	if (field === 'animates') return value ? xml.removeAttr(doc.xml, c.el, field) : xml.setAttr(doc.xml, c.el, field, 'NO');
	if ((field === TRANSITION && value === 'partialCurl' && read(c, PRESENTATION) !== 'fullScreen') ||
		(field === PRESENTATION && value !== 'fullScreen' && read(c, TRANSITION) === 'partialCurl')) {
		throw new Error('Partial Curl requires a Full Screen presentation.');
	}
	const edits = value === '' ? xml.removeAttr(doc.xml, c.el, field) : xml.setAttr(doc.xml, c.el, field, value);
	if (field === 'customClass' && !value) edits.push(...xml.removeAttr(doc.xml, c.el, 'customModule'));
	if (field === 'customModule' || (field === 'customClass' && !value)) edits.push(...xml.removeAttr(doc.xml, c.el, 'customModuleProvider'));
	return edits;
}

module.exports = { pasteTargetField, editPasteTarget, relationships, isRelationship, connectionFields, setConnection, popoverAnchor, actionEvents };
