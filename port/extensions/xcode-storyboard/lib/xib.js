'use strict';
const { attr, child, childrenNamed, elements } = require('./xml');
const { ibNumber, rectAttrs } = require('./format');
const { screenOf } = require('./devices');
const { frameOf } = require('./model');
const { make, SIZES, cellSpec } = require('./library');
const { controllerSpec, SCENE_KINDS } = require('./scenes');
const { simulatedSize } = require('./simulated-size');
const referenced = el => el.attrs.some(a => ['ref', 'reference', 'source', 'target', 'destination'].includes(a.n));

// An unrecognized archive can have doc.kind === 'xib'. Do not turn it into a UIKit archive.
function editableXib(doc) {
	if (doc.kind !== 'xib' || !doc.supported || child(doc.root, 'scenes') || attr(doc.root, 'objects') !== undefined) return false;
	const type = doc.platform === 'tvos' ? 'com.apple.InterfaceBuilder.AppleTV.XIB' : 'com.apple.InterfaceBuilder3.CocoaTouch.XIB';
	if (attr(doc.root, 'type') !== type || elements(doc.root).some(el => attr(el, 'key') === 'objects')) return false;
	const holders = childrenNamed(doc.root, 'objects');
	if (!holders.length) return true;
	return holders.length === 1 && !referenced(holders[0]) && !holders[0].attrs.some(a => a.n === 'id' || a.n === 'key');
}

// canvasLocation is a center in design coordinates. It must not move the view's frame in the loaded nib.
function nextLocation(doc, device, width) {
	let rightmost;
	for (const entry of doc.topLevel) {
		const point = childrenNamed(entry.el, 'point').find(node => attr(node, 'key') === 'canvasLocation');
		if (!point) continue;
		const x = Number(attr(point, 'x')), y = Number(attr(point, 'y'));
		if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(y) > 1e9) continue;
		const view = entry.kind === 'controller' ? entry.children.find(item => attr(item.el, 'key') === 'view') : entry;
		const frame = simulatedSize(entry.el) ?? (view && frameOf(view.el));
		const extent = frame?.width ?? (entry.kind === 'controller' ? device.width : 0);
		const right = x + Math.max(0, extent) / 2;
		if (!rightmost || right > rightmost.right) rightmost = { right, y };
	}
	if (!rightmost) return;
	const center = rightmost.right + 72 + width / 2;
	if (Math.abs(center) <= 1e9) return { name: 'point', attrs: [['key', 'canvasLocation'], ['x', ibNumber(center)], ['y', ibNumber(rightmost.y)]] };
}

// UIKit passes these keys to UINib at instantiation. File's Owner and First Responder share the XML tag.
const reservedKey = value => !value?.trim() || /^IB(?:FilesOwner|FirstResponder|UnwindPlaceholder|Exit|Storyboard|Application|ProxyOwner)/.test(value);
function externalObject(doc, entry) {
	if (entry?.tag !== 'placeholder' || entry.id === '-1' || entry.id === '-2' || !entry.id ||
		!editableXib(doc) || doc.launchScreen || doc.duplicates?.includes(entry.id) || referenced(entry.el) ||
		attr(entry.el, 'sceneMemberID') !== undefined || !doc.topLevel.includes(entry)) return false;
	return !reservedKey(attr(entry.el, 'placeholderIdentifier'));
}

function checkExternalKey(doc, entry, value) {
	if (!externalObject(doc, entry) || reservedKey(value) || value !== value.trim() || /[\r\n\t]/.test(value)) {
		throw new Error('Enter a nonempty external object identifier without a reserved role or line breaks.');
	}
	if (doc.topLevel.some(item => item !== entry && attr(item.el, 'placeholderIdentifier') === value)) {
		throw new Error('Another external object already uses that identifier.');
	}
}

function rootSpec(doc, kind, id, nextId) {
	const device = doc.platform === 'tvos' ? { width: 1920, height: 1080 } : screenOf(doc.device?.id, doc.device?.orientation);
	let spec, width;
	if (kind === 'externalObject') {
		const used = new Set(doc.topLevel.map(entry => attr(entry.el, 'placeholderIdentifier')));
		let name = 'Object';
		for (let n = 2; used.has(name); n++) name = 'Object' + n;
		return { name: 'placeholder', attrs: [['placeholderIdentifier', name], ['id', id]] };
	}
	if (kind === 'customObject') {
		spec = { name: kind, attrs: [['id', id]], kids: [] };
		width = 0;
	} else if (SCENE_KINDS.includes(kind)) {
		spec = controllerSpec(doc, kind, id, nextId, device);
		width = device.width;
	} else if (kind === 'tableViewCell' || kind === 'collectionViewCell') {
		width = kind === 'tableViewCell' ? 320 : 80;
		spec = cellSpec(kind, id, nextId, undefined, width);
	} else if (['view', 'window', 'collectionReusableView', 'refreshControl'].includes(kind)) {
		width = kind === 'window' ? device.width : 320;
		const height = { view: 120, window: device.height, collectionReusableView: 44, refreshControl: 60 }[kind];
		const kids = [
			{ name: 'rect', attrs: [['key', 'frame'], ...rectAttrs({ x: 0, y: 0, width, height })] },
			{ name: 'autoresizingMask', attrs: [['key', 'autoresizingMask'], ['widthSizable', 'YES'], ['heightSizable', 'YES']] },
		];
		if (kind === 'view' && attr(doc.root, 'useSafeAreas') === 'YES') kids.push({ name: 'viewLayoutGuide', attrs: [['key', 'safeArea'], ['id', nextId()]] });
		if (kind !== 'window') kids.push({ name: 'freeformSimulatedSizeMetrics', attrs: [['key', 'simulatedDestinationMetrics']] });
		spec = { name: kind, attrs: [['contentMode', 'scaleToFill'], ['id', id]], kids };
	} else {
		width = SIZES[kind][0];
		spec = make(kind, id, {}, nextId, { platform: doc.platform });
		spec.attrs = spec.attrs.filter(([name]) => name !== 'fixedFrame' && name !== 'translatesAutoresizingMaskIntoConstraints');
		spec.kids.push({ name: 'freeformSimulatedSizeMetrics', attrs: [['key', 'simulatedDestinationMetrics']] });
	}
	const point = nextLocation(doc, device, width);
	if (point) spec.kids.push(point);
	return spec;
}

// Only known, indexed incoming links are removed by the structure editor. Unmodeled links must not dangle.
function checkRootDeletion(doc, entry, gone) {
	const proxy = externalObject(doc, entry);
	if (!editableXib(doc) || !entry.id || referenced(entry.el) || (!proxy && (entry.tag === 'placeholder' || attr(entry.el, 'placeholderIdentifier') !== undefined)) ||
		gone.has('-1') || gone.has('-2')) throw new Error('This XIB object cannot be removed.');
	const stack = [doc.root];
	while (stack.length) {
		const node = stack.pop();
		if (node === entry.el) continue;
		const id = attr(node, 'id');
		if (gone.has(id)) throw new Error('This XIB object contains an ambiguous identifier.');
		for (const { n, v } of node.attrs) {
			if (!gone.has(v) || !['ref', 'reference', 'source', 'target', 'destination', 'firstItem', 'secondItem'].includes(n)) continue;
			if (n === 'destination' && ['outlet', 'outletCollection', 'action'].includes(node.name) && doc.connections.get(id)?.el === node) continue;
			if ((n === 'firstItem' || n === 'secondItem') && doc.constraints.get(id)?.el === node) continue;
			throw new Error('This XIB object has a reference that cannot be removed safely.');
		}
		for (const kid of elements(node)) stack.push(kid);
	}
}

module.exports = { editableXib, rootSpec, externalObject, checkExternalKey, checkRootDeletion };
