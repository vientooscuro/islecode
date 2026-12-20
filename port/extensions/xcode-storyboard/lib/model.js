'use strict';
// Typed, read-only access to an Interface Builder document over the lossless XML layer (xml.js). Nothing is copied out of
// the tree and nothing unknown is dropped: an element this file has no word for is an object with its tag, id and elements.
const xml = require('./xml');
const { VIEW_KINDS } = require('./library');

const VIEW_TAGS = new Set([...VIEW_KINDS, 'window', 'tableViewCell', 'collectionViewCell', 'collectionViewFullScreenCell', 'collectionReusableView', 'refreshControl']);

const { attr, child, childrenNamed, elements } = xml;

const PLATFORMS = { 'iOS.CocoaTouch': 'ios', 'iOS.CocoaTouch.iPad': 'ios', 'watchKit': 'watchos', 'MacOSX.Cocoa': 'macos', 'tvOS.CocoaTouch': 'tvos', AppleTV: 'tvos' };
// Elements whose children are objects of the scene or the document, never views of a hierarchy.
const NON_VIEW = new Set(['connections', 'constraints', 'variation', 'userDefinedRuntimeAttributes', 'fontDescription', 'color', 'rect', 'autoresizingMask', 'state', 'point', 'size', 'inset', 'nil', 'string', 'attributedString', 'mutableData', 'accessibility', 'edgeInsets', 'directionalEdgeInsets', 'offsetWrapper']);

const CONTAINERS = new Set(['subviews', 'prototypes', 'items', 'objects', 'layoutGuides', 'cells', 'gestureRecognizers']);

const num = (value, fallback) => {
	const parsed = value === undefined ? NaN : Number(value);
	return Number.isFinite(parsed) ? parsed : fallback;
};

/** Reads the geometry elements: `<rect key="frame" x= y= width= height=/>`. */
function geometry(el, key, names) {
	const found = el.kids.find(kid => kid.t === 'e' && attr(kid, 'key') === key);
	if (!found) {
		return undefined;
	}
	const out = { el: found };
	for (const name of names) {
		out[name] = num(attr(found, name), 0);
	}
	return out;
}

const frameOf = el => geometry(el, 'frame', ['x', 'y', 'width', 'height']);

function openDocument(text) {
	const parsed = xml.parse(text);
	const root = parsed.root;
	if (root.name !== 'document') {
		throw new xml.XmlError('This is not an Interface Builder document', text, root.s);
	}
	const type = attr(root, 'type') ?? '';
	const runtime = attr(root, 'targetRuntime') ?? '';
	const doc = {
		text,
		xml: parsed,
		root,
		kind: type.endsWith('.Storyboard.XIB') || type === 'com.apple.InterfaceBuilder.AppleTV.Storyboard' ? 'storyboard' : 'xib',
		runtime,
		platform: PLATFORMS[runtime] ?? (runtime.startsWith('iOS') ? 'ios' : 'other'),
		toolsVersion: attr(root, 'toolsVersion'),
		launchScreen: attr(root, 'launchScreen') === 'YES',
		initialViewController: attr(root, 'initialViewController'),
		initialMenu: attr(root, 'initialMenu'),
		scenes: [],
		topLevel: [],
		objects: new Map(),
		constraints: new Map(),
		connections: new Map(),
		ids: new Set(),
	};
	doc.supported = doc.platform === 'ios' || doc.platform === 'tvos';
	const device = child(root, 'device');
	doc.device = device && { id: attr(device, 'id'), orientation: attr(device, 'orientation'), appearance: attr(device, 'appearance') };
	doc.resources = readResources(root);
	index(doc);
	return doc;
}

function readResources(root) {
	const resources = child(root, 'resources');
	const out = { images: [], colors: [], systemColors: [], other: [] };
	for (const el of resources ? elements(resources) : []) {
		const name = attr(el, 'name');
		if (el.name === 'image') {
			out.images.push({ el, name, width: num(attr(el, 'width')), height: num(attr(el, 'height')) });
		} else if (el.name === 'namedColor') {
			out.colors.push({ el, name });
		} else if (el.name === 'systemColor') {
			out.systemColors.push({ el, name });
		} else {
			out.other.push({ el, name });
		}
	}
	return out;
}

function index(doc) {
	const { root } = doc;
	const scenes = child(root, 'scenes');
	for (const el of scenes ? childrenNamed(scenes, 'scene') : []) {
		const objects = child(el, 'objects');
		const point = el.kids.find(kid => kid.t === 'e' && kid.name === 'point' && attr(kid, 'key') === 'canvasLocation');
		const scene = { el, id: attr(el, 'sceneID'), objects: [], canvas: point && { x: num(attr(point, 'x'), 0), y: num(attr(point, 'y'), 0), el: point }, comment: undefined };
		const at = el.parent.kids.indexOf(el);
		for (let k = at - 1; k >= 0; k--) {
			const sibling = el.parent.kids[k];
			if (sibling.t === 't') {
				continue;
			}
			if (sibling.t === 'c') {
				scene.comment = doc.text.slice(sibling.s + 4, sibling.e - 3);
			}
			break;
		}
		doc.scenes.push(scene);
		if (scene.id) {
			doc.ids.add(scene.id);
		}
		for (const object of objects ? elements(objects) : []) {
			const entry = register(doc, object, undefined, scene);
			scene.objects.push(entry);
			if (entry.tag === 'menu' && attr(object, 'sceneMemberID') === 'viewController') scene.menu ??= entry;
			scene.controller ??= entry.kind === 'controller' ? entry : undefined;
		}
	}
	const objects = child(root, 'objects');
	for (const object of objects ? elements(objects) : []) {
		doc.topLevel.push(register(doc, object, undefined, undefined));
	}
}

const KIND_OF = (el, parent) => {
	// IB uses the viewController scene role for a UIMenu. It has its own entry point and no UIView.
	if (el.name === 'menu') return 'item';
	if (el.name === 'searchDisplayController') return 'object';
	if (attr(el, 'sceneMemberID') === 'viewController' || el.name.endsWith('Controller')) {
		return 'controller';
	}
	// A reference missing its scene role must not become an editable view merely because it has a frame.
	if (el.name === 'viewControllerPlaceholder') return 'object';
	if (el.name === 'placeholder') {
		return 'placeholder';
	}
	if (el.name === 'viewLayoutGuide' || el.name === 'keyboardLayoutGuide' || el.name === 'viewControllerLayoutGuide' || el.name === 'layoutGuide') {
		return 'guide';
	}
	if (el.name.endsWith('Item') || ['toolbarItems', 'barButtonItemGroup', 'command', 'commandAlternate', 'keyCommand'].includes(el.name)) return 'item';
	if (el.name === 'tableViewSection') return 'object';
	if (VIEW_TAGS.has(el.name)) return 'view';
	if (el.name === 'gestureRecognizer' || el.name.endsWith('GestureRecognizer') || el.name.endsWith('Layout') || el.name === 'collectionViewFlowLayout') return 'object';
	return frameOf(el) || attr(el, 'key') === 'view' || parent?.kind === 'view' ? 'view' : 'object';
};

/** Walks `el` with an explicit stack: indexes every element with an id and the constraints and connections under it. */
function register(doc, el, parent, scene) {
	const entry = makeEntry(doc, el, parent, scene);
	const stack = [entry];
	while (stack.length > 0) {
		const current = stack.pop();
		const holder = current.el;
		// IB serializes a collection cell's content view without an id. Its subviews remain selectable
		// children of the cell, and their original XML parent is retained for edits.
		const kids = (current.tag === 'collectionViewCell' || current.tag === 'collectionViewFullScreenCell') ? elements(holder).flatMap(kid =>
			kid.name === 'view' && attr(kid, 'key') === 'contentView' && attr(kid, 'id') === undefined ? elements(kid) : [kid]) : elements(holder);
		for (const kid of kids) {
			if (kid.name === 'constraints') {
				for (const constraint of childrenNamed(kid, 'constraint')) {
					const item = readConstraint(constraint, current);
					if (item.id) {
						doc.constraints.set(item.id, item);
					}
					current.constraints.push(item);
				}
			} else if (kid.name === 'connections') {
				for (const connection of elements(kid)) {
					const item = readConnection(connection, current);
					if (item.id) {
						doc.connections.set(item.id, item);
					}
					current.connections.push(item);
				}
			} else if (CONTAINERS.has(kid.name) || (current.tag === 'menu' && kid.name === 'children') || (current.tag === 'tableView' && kid.name === 'sections') ||
				(current.kind === 'controller' && ['toolbarItems', 'keyCommands'].includes(kid.name)) ||
				(current.tag === 'command' && kid.name === 'alternates') ||
				(current.tag === 'barButtonItemGroup' && kid.name === 'barButtonItems') ||
				(current.tag === 'navigationItem' && ['leftBarButtonItems', 'rightBarButtonItems', 'centerItemGroups'].includes(kid.name))) {
				for (const sub of elements(kid)) {
					// Alternates without IDs are edited inline on their command.
					if (kid.name === 'alternates' && (sub.name !== 'commandAlternate' || !attr(sub, 'id'))) continue;
					const made = makeEntry(doc, sub, current, scene);
					current.children.push(made);
					stack.push(made);
				}
			} else if (!NON_VIEW.has(kid.name) && attr(kid, 'id') !== undefined) {
				const made = makeEntry(doc, kid, current, scene);
				current.children.push(made);
				stack.push(made);
			}
		}
	}
	return entry;
}

function makeEntry(doc, el, parent, scene) {
	const id = attr(el, 'id');
	const entry = { el, source: doc.text, id, tag: el.name, parent, scene, kind: KIND_OF(el, parent), children: [], constraints: [], connections: [] };
	if (entry.tag === 'viewControllerPlaceholder') {
		entry.reference = {
			storyboard: stringProperty(entry, 'storyboardName'),
			identifier: stringProperty(entry, 'referencedIdentifier'),
			bundle: stringProperty(entry, 'bundleIdentifier'),
		};
	}
	if (id !== undefined) {
		doc.ids.add(id);
		// A duplicate id keeps the first entry; the checker reports the others.
		if (!doc.objects.has(id)) {
			doc.objects.set(id, entry);
		} else {
			(doc.duplicates ??= []).push(id);
		}
	}
	return entry;
}

function stringProperty(entry, key) {
	const value = attr(entry.el, key);
	if (value !== undefined) return value;
	const node = entry.el.kids.find(kid => kid.t === 'e' && attr(kid, 'key') === key);
	return node?.name === 'string' && attr(node, 'id') === undefined && node.kids.every(kid => kid.t === 't')
		? xml.textOf({ text: entry.source }, node) : '';
}

function editableReference(doc, entry) {
	return !!entry.reference && doc.supported && !doc.launchScreen && doc.kind === 'storyboard' &&
		entry.scene?.controller === entry && doc.objects.get(entry.id) === entry &&
		!doc.duplicates?.includes(entry.id) && !doc.constraints.has(entry.id) && !doc.connections.has(entry.id) &&
		entry.scene.objects.every(item => item === entry || item.kind !== 'controller');
}

function readConstraint(el, owner) {
	return {
		el,
		owner,
		id: attr(el, 'id'),
		first: attr(el, 'firstItem'),
		firstAttribute: attr(el, 'firstAttribute'),
		relation: attr(el, 'relation') ?? 'equal',
		second: attr(el, 'secondItem'),
		secondAttribute: attr(el, 'secondAttribute'),
		constant: num(attr(el, 'constant'), 0),
		multiplier: attr(el, 'multiplier') ?? '1',
		priority: num(attr(el, 'priority'), 1000),
		isActive: attr(el, 'isActive') !== 'NO',
		variations: childrenNamed(el, 'variation').map(variation => ({ el: variation, key: attr(variation, 'key') })),
	};
}

function readConnection(el, owner) {
	return {
		el,
		owner,
		kind: el.name === 'segue' && attr(el, 'kind') === 'relationship' ? 'relationship' : el.name,
		id: attr(el, 'id'),
		property: attr(el, 'property'),
		selector: attr(el, 'selector'),
		destination: attr(el, 'destination'),
		eventType: attr(el, 'eventType'),
		segueKind: attr(el, 'kind'),
		identifier: attr(el, 'identifier'),
		relationship: attr(el, 'relationship'),
		collectionClass: attr(el, 'collectionClass'),
		customClass: attr(el, 'customClass'),
	};
}

/** Every segue of the document with the scenes at both ends. */
function segues(doc) {
	const out = [];
	for (const connection of doc.connections.values()) {
		if (connection.el.name !== 'segue') {
			continue;
		}
		const target = connection.destination ? doc.objects.get(connection.destination) : undefined;
		out.push({ connection, from: connection.owner, fromScene: connection.owner.scene, to: target, toScene: target?.scene });
	}
	return out;
}

/** Connections whose destination or property is gone from the document: an outlet to a deleted view, a segue to nothing. */
function brokenConnections(doc) {
	const out = [];
	for (const connection of doc.connections.values()) {
		if (connection.destination !== undefined && !doc.objects.has(connection.destination) && !doc.ids.has(connection.destination)) {
			out.push({ connection, reason: 'destination' });
		}
	}
	for (const constraint of doc.constraints.values()) {
		for (const item of [constraint.first, constraint.second]) {
			if (item !== undefined && !doc.objects.has(item)) {
				out.push({ constraint, reason: 'item' });
				break;
			}
		}
	}
	return out;
}

function userDefinedAttributes(el) {
	const holder = child(el, 'userDefinedRuntimeAttributes');
	return (holder ? childrenNamed(holder, 'userDefinedRuntimeAttribute') : []).map(item => {
		const value = elements(item).find(inner => attr(inner, 'key') === 'value');
		return { el: item, type: attr(item, 'type'), keyPath: attr(item, 'keyPath'), value: attr(item, 'value'), element: value };
	});
}

function variationsOf(el) {
	return childrenNamed(el, 'variation').map(variation => ({ el: variation, key: attr(variation, 'key'), traits: parseTraits(attr(variation, 'key')) }));
}

/** `widthClass=compact,heightClass=regular` -> { widthClass: 'compact', heightClass: 'regular' }; `default` -> {}. */
function parseTraits(key) {
	const out = {};
	for (const part of (key ?? '').split(/\s+|,\s*|-(?=[a-zA-Z]+=)/)) {
		const [name, value] = part.split('=');
		if (value !== undefined && /^[A-Za-z]+$/.test(name)) {
			out[name] = value;
		}
	}
	return out;
}

/** Walks entries depth first. */
function* walk(entries) {
	const stack = [...entries].reverse();
	while (stack.length > 0) {
		const entry = stack.pop();
		yield entry;
		for (let k = entry.children.length - 1; k >= 0; k--) {
			stack.push(entry.children[k]);
		}
	}
}

module.exports = { openDocument, frameOf, geometry, segues, brokenConnections, userDefinedAttributes, variationsOf, parseTraits, walk, num, stringProperty, editableReference };
