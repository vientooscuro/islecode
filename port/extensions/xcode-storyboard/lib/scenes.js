'use strict';
// A scene and all of its owned scenes are inserted in one edit. A container's relationship
// segues never retarget an existing scene.
const xml = require('./xml');
const { newId, ibNumber, rectAttrs } = require('./format');
const { screenOf } = require('./devices');
const { listParts } = require('./library');
const { stringProperty } = require('./model');
const { labelOf } = require('./schema');

const { attr, child, elements } = xml;
const SCENE_KINDS = Object.freeze([
	'viewController', 'tableViewController', 'collectionViewController', 'navigationController', 'tabBarController',
	'splitViewController', 'pageViewController', 'avPlayerViewController', 'glkViewController', 'lookAroundViewController', 'imagePickerController', 'viewControllerPlaceholder', 'menu',
]);
const CONTROLLERS = SCENE_KINDS.filter(kind => kind !== 'menu');
const TV_SCENES = CONTROLLERS.filter(kind => kind !== 'lookAroundViewController' && kind !== 'imagePickerController');
const sceneKinds = doc => doc.platform === 'tvos' ? TV_SCENES : doc.kind === 'xib' ? CONTROLLERS : SCENE_KINDS;
const DEFAULTS = {
	pageViewController: [['transitionStyle', 'scroll'], ['navigationOrientation', 'horizontal'], ['spineLocation', 'none']],
	avPlayerViewController: [['videoGravity', 'resizeAspect']],
	glkViewController: [['preferredFramesPerSecond', '60']],
};

function idFactory(doc) {
	const used = new Set(doc.ids);
	for (const id of doc.connections.keys()) used.add(id);
	for (const id of doc.constraints.keys()) used.add(id);
	return () => newId(used);
}

// Keep comments and instructions in otherwise empty collections, including a document's initial <scenes>.
function insertSpec(doc, parent, spec, at) {
	if (!parent.self && !elements(parent).length && doc.text.slice(parent.oe, parent.cs).trim()) {
		const eol = xml.eolOf(doc.text);
		const base = xml.indentOf(doc.text, parent) ?? '';
		const text = typeof spec === 'string' ? spec : xml.render(spec, base + '    ', eol);
		return [{ start: parent.cs, end: parent.cs, text: eol + text + eol + base }];
	}
	return xml.insertChild(doc.xml, parent, spec, at);
}

function storyboardIdentifier(doc, kind) {
	const base = kind === 'viewControllerPlaceholder' ? 'StoryboardReference' : kind[0].toUpperCase() + kind.slice(1);
	const used = new Set();
	for (const object of doc.objects.values()) {
		const name = object.kind === 'controller' ? stringProperty(object, 'storyboardIdentifier') : attr(object.el, 'storyboardIdentifier');
		if (name) used.add(name);
	}
	if (!used.has(base)) return base;
	let suffix = 2;
	while (used.has(base + suffix)) suffix++;
	return base + suffix;
}

const frame = (width, height, y = 0) => ({ name: 'rect', attrs: [['key', 'frame'], ...rectAttrs({ x: 0, y, width, height })] });
const mask = () => ({ name: 'autoresizingMask', attrs: [['key', 'autoresizingMask'], ['widthSizable', 'YES'], ['heightSizable', 'YES']] });

function rootView(doc, kind, controller, nextId, size) {
	const list = kind === 'tableViewController' || kind === 'collectionViewController';
	const name = kind === 'viewController' ? 'view' : kind.replace('Controller', '');
	const parts = list ? listParts(name, nextId, size.width, doc.kind === 'storyboard') : { attrs: [['contentMode', 'scaleToFill']], kids: [] };
	const attrs = [['key', 'view'], ...parts.attrs, ['id', nextId()]];
	const kids = [frame(size.width, size.height), mask()];
	if (!list && attr(doc.root, 'useSafeAreas') === 'YES') kids.push({ name: 'viewLayoutGuide', attrs: [['key', 'safeArea'], ['id', nextId()]] });
	// Old documents may lack the capability and matching resource; keep their existing deployment metadata intact.
	if (doc.resources.systemColors.some(color => color.name === 'systemBackgroundColor')) {
		kids.push({ name: 'color', attrs: [['key', 'backgroundColor'], ['systemColor', 'systemBackgroundColor']] });
	}
	kids.push(...parts.kids);
	if (list) {
		kids.push({ name: 'connections', kids: ['dataSource', 'delegate'].map(property => ({
			name: 'outlet', attrs: [['property', property], ['destination', controller], ['id', nextId()]],
		})) });
	}
	return { name, attrs, kids };
}

// A XIB stores the same owned view or bar, without scenes, child controllers or relationship segues.
function controllerSpec(doc, kind, id, nextId, size) {
	const kids = [];
	if (kind === 'navigationController' || kind === 'imagePickerController' || kind === 'tabBarController') {
		const tabs = kind === 'tabBarController';
		const bar = tabs ? 'tabBar' : 'navigationBar';
		kids.push({ name: bar, attrs: [['key', bar], ['contentMode', 'scaleToFill'], ['id', nextId()]], kids: [
			frame(size.width, tabs ? 49 : 44, tabs ? size.height - 49 : 0), { name: 'autoresizingMask', attrs: [['key', 'autoresizingMask']] },
		] });
	} else if (['viewController', 'tableViewController', 'collectionViewController', 'glkViewController'].includes(kind)) {
		kids.push(rootView(doc, kind, id, nextId, size));
	}
	return { name: kind, attrs: [...(DEFAULTS[kind] ?? []), ['id', id]], kids };
}

function scene(nextId, kind, controller, position, kids, identifier, title) {
	const attrs = kind === 'menu' ? [['isSystemItem', 'YES'], ['title', 'Root'], ['identifier', 'com.apple.menu.root']] :
		[['storyboardIdentifier', identifier], ['title', title], ...(DEFAULTS[kind] ?? [])];
	attrs.push(['id', controller], ['sceneMemberID', 'viewController']);
	return {
		name: 'scene', attrs: [['sceneID', nextId()]], kids: [
			{ name: 'objects', kids: [
				{ name: kind, attrs, kids },
				{ name: 'placeholder', attrs: [['placeholderIdentifier', 'IBFirstResponder'], ['id', nextId()], ['userLabel', 'First Responder'], ['sceneMemberID', 'firstResponder']] },
			] },
			{ name: 'point', attrs: [['key', 'canvasLocation'], ['x', ibNumber(position.x)], ['y', ibNumber(position.y)]] },
		],
	};
}

function insertScenes(doc, specs) {
	const eol = xml.eolOf(doc.text);
	const holder = child(doc.root, 'scenes');
	const entries = specs.flatMap(spec => ['<!--' + labelOf(spec.kids[0].kids[0].name) + '-->', spec]);
	if (!holder) {
		const index = elements(doc.root).findIndex(node => node.name === 'resources');
		return insertSpec(doc, doc.root, { name: 'scenes', kids: entries }, index < 0 ? undefined : index);
	}
	const indent = (xml.indentOf(doc.text, holder) ?? '') + '    ';
	const rendered = entries.map(item => typeof item === 'string' ? indent + item : xml.render(item, indent, eol)).join(eol);
	return insertSpec(doc, holder, rendered);
}

function addScene(doc, kind, nextId = idFactory(doc), embeddedSize) {
	if (!doc.supported || doc.kind !== 'storyboard' || doc.launchScreen) throw new Error('Only standard storyboards can have new scenes.');
	if (!sceneKinds(doc).includes(kind)) throw new Error('Unknown scene type.');
	if (kind === 'viewControllerPlaceholder' && embeddedSize) throw new Error('Create a storyboard reference as a separate scene.');
	if (xml.childrenNamed(doc.root, 'scenes').length > 1) throw new Error('This document has more than one scenes collection.');
	const id = nextId();
	const device = screenOf(doc.device?.id, doc.device?.orientation);
	const size = embeddedSize ?? device;
	const gap = Math.max(840, device.width + 200);
	let rightmost;
	for (const current of doc.scenes) {
		if (current.canvas && (!rightmost || current.canvas.x > rightmost.x)) rightmost = current.canvas;
	}
	const at = { x: doc.scenes.length ? (rightmost?.x ?? 0) + gap : 0, y: rightmost?.y ?? 0 };
	if (kind === 'menu') {
		if (embeddedSize) throw new Error('A main menu must be a separate scene.');
		const edits = insertScenes(doc, [scene(nextId, kind, id, at, [])]);
		if (!doc.initialMenu && !doc.scenes.some(item => item.menu)) edits.push(...xml.setAttr(doc.xml, doc.root, 'initialMenu', id));
		return { id, edits };
	}
	const identifier = embeddedSize ? undefined : storyboardIdentifier(doc, kind);
	const children = [];
	const { kids } = controllerSpec(doc, kind, id, nextId, size);
	if (kind === 'navigationController' || kind === 'tabBarController' || kind === 'splitViewController') {
		const tabs = kind === 'tabBarController';
		const split = kind === 'splitViewController';
		const links = [];
		const destinations = tabs ? [['First', 'viewControllers'], ['Second', 'viewControllers']] :
			split ? [['Primary', 'masterViewController'], ['Detail', 'detailViewController']] : [['Root', 'rootViewController']];
		for (const [title, relationship] of destinations) {
			const destination = nextId();
			const position = { x: at.x + gap, y: at.y + (destinations.length > 1 ? (links.length ? 1 : -1) * (size.height / 2 + 90) : 0) };
			const item = tabs ? 'tabBarItem' : 'navigationItem';
			const content = [rootView(doc, 'viewController', destination, nextId, size)];
			if (!split) content.push({ name: item, attrs: [['key', item], ['title', title], ['id', nextId()]] });
			children.push(scene(nextId, 'viewController', destination, position, content, undefined, split ? title : undefined));
			links.push({ name: 'segue', attrs: [['destination', destination], ['kind', 'relationship'], ['relationship', relationship], ['id', nextId()]] });
		}
		kids.push({ name: 'connections', kids: links });
	}
	const edits = insertScenes(doc, [scene(nextId, kind, id, at, kids, identifier), ...children]);
	if (!doc.scenes.some(item => item.controller) && !embeddedSize && !doc.initialViewController) edits.push(...xml.setAttr(doc.xml, doc.root, 'initialViewController', id));
	return { edits, id };
}

module.exports = { addScene, SCENE_KINDS, sceneKinds, controllerSpec, idFactory, insertSpec };
