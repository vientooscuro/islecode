'use strict';
// The hierarchy file the kit wrote, read as untrusted data: bounded depth and size, every field type-checked,
// strings cut, image names restricted to "<number>.png". The result is a flat list the page can virtualize.
const MAX_NODES = 8000;
const MAX_DEPTH = 300;
const MAX_TEXT = 512;

const text = (value, max = MAX_TEXT) => (typeof value === 'string' ? value.slice(0, max) : undefined);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const box = value => (Array.isArray(value) && value.length === 4 && value.every(finite) ? value : [0, 0, 0, 0]);
const num = (value, fallback = 0) => (finite(value) ? value : fallback);

function cleanList(list, pick, limit) {
	return Array.isArray(list) ? list.slice(0, limit).map(item => (item && typeof item === 'object' ? pick(item) : undefined)).filter(Boolean) : [];
}

const cleanProperty = item => (typeof item.name === 'string' && ['string', 'boolean', 'number'].includes(typeof item.value) ? { name: text(item.name, 128), value: text(String(item.value), 1024) } : undefined);

const cleanConstraint = item => ({
	description: text(item.description, 1024) ?? '',
	first: text(item.first, 160) ?? '',
	firstAttribute: num(item.firstAttribute),
	relation: num(item.relation),
	second: text(item.second, 160) ?? '',
	secondAttribute: num(item.secondAttribute),
	constant: num(item.constant),
	multiplier: num(item.multiplier, 1),
	priority: num(item.priority, 1000),
	active: item.active !== false,
	identifier: text(item.identifier, 160),
});

// Compare bounds on the same linear expression only. Inactive and optional constraints can legally disagree.
function markConflicts(items) {
	const bounds = new Map();
	for (const item of items) {
		if (!item.active || item.priority < 1000 || !item.first || item.first === '-' || !item.firstAttribute) continue;
		const key = JSON.stringify([item.first, item.firstAttribute, item.second, item.secondAttribute, item.multiplier]);
		const range = bounds.get(key) ?? { lower: -Infinity, upper: Infinity, items: [] };
		if (item.relation >= 0) range.lower = Math.max(range.lower, item.constant);
		if (item.relation <= 0) range.upper = Math.min(range.upper, item.constant);
		range.items.push(item);
		bounds.set(key, range);
	}
	let conflict = false;
	for (const { lower, upper, items } of bounds.values()) {
		if (lower <= upper + 1e-6) continue;
		conflict = true;
		for (const item of items) {
			if ((item.relation >= 0 && item.constant > upper + 1e-6) || (item.relation <= 0 && item.constant < lower - 1e-6)) {
				item.conflict = true;
			}
		}
	}
	return conflict;
}

function cleanLayer(layer) {
	if (!layer || typeof layer !== 'object') {
		return {};
	}
	const out = { class: text(layer.class, 160), cornerRadius: num(layer.cornerRadius), borderWidth: num(layer.borderWidth), opacity: num(layer.opacity, 1), masksToBounds: layer.masksToBounds === true, zPosition: num(layer.zPosition) };
	if (text(layer.borderColor, 16)) out.borderColor = text(layer.borderColor, 16);
	if (layer.hasMask === true) out.hasMask = true;
	if (layer.shadow && typeof layer.shadow === 'object') out.shadow = { opacity: num(layer.shadow.opacity), radius: num(layer.shadow.radius) };
	return out;
}

/** { app, screen, nodes: [{ id, parent, depth, kind, class, ..., childCount }], windows: [root ids] } or throws. */
function readHierarchy(json) {
	if (!json || typeof json !== 'object' || !Array.isArray(json.windows)) {
		throw new Error('Not a view hierarchy file.');
	}
	const nodes = [];
	const roots = [];
	let truncated = json.truncated === true || json.windows.length > 64;
	// Iterative: a hostile file cannot overflow the stack.
	const stack = json.windows.slice(0, 64).map(node => ({ node, parent: -1, depth: 0 })).reverse();
	while (stack.length > 0 && nodes.length < MAX_NODES) {
		const { node, parent, depth } = stack.pop();
		if (depth > MAX_DEPTH) truncated = true;
		if (!node || typeof node !== 'object' || depth > MAX_DEPTH) {
			continue;
		}
		const id = nodes.length;
		const image = typeof node.image === 'string' && /^\d{1,9}\.png$/.test(node.image) ? node.image : undefined;
		const children = Array.isArray(node.children) ? node.children : [];
		const constraints = cleanList(node.constraints, cleanConstraint, 100);
		const layoutConstraints = cleanList(node.layoutConstraints, cleanConstraint, 80);
		const count = Math.min(children.length, 5000, Math.max(0, MAX_NODES - nodes.length - stack.length - 1));
		if (count < children.length) truncated = true;
		nodes.push({
			id, sourceId: num(node.id, id), parent, depth,
			kind: ['view', 'layer', 'accessibility'].includes(node.kind) ? node.kind : 'view',
			class: text(node.class, 200) ?? '?',
			address: typeof node.address === 'string' && /^0x[0-9a-f]{1,16}$/.test(node.address ?? '') ? node.address : undefined,
			frame: box(node.frame), bounds: box(node.bounds), windowFrame: box(node.windowFrame),
			alpha: num(node.alpha, 1), hidden: node.hidden === true, clips: node.clips === true, opaque: node.opaque === true,
			interaction: node.interaction === true, tag: num(node.tag),
			accessibilityId: text(node.accessibilityId, 200), accessibilityLabel: text(node.accessibilityLabel, 300),
			background: text(node.background, 16), tint: text(node.tint, 16), controller: text(node.controller, 200) ?? nodes[parent]?.controller,
			ambiguous: node.ambiguous === true, image,
			windowLevel: finite(node.windowLevel) ? node.windowLevel : undefined, isKey: node.isKey === true ? true : undefined,
			layer: cleanLayer(node.layer),
			properties: cleanList(node.properties, cleanProperty, 60),
			constraints, layoutConstraints,
			conflict: (constraints.length + layoutConstraints.length > 1) && markConflicts([...constraints, ...layoutConstraints]),
			childCount: count,
		});
		if (parent === -1) {
			roots.push(id);
		}
		for (let index = count - 1; index >= 0; index--) {
			stack.push({ node: children[index], parent: id, depth: depth + 1 });
		}
	}
	const screen = json.screen && finite(json.screen.width) && finite(json.screen.height) ? { width: json.screen.width, height: json.screen.height, scale: num(json.screen.scale, 1) } : { width: 0, height: 0, scale: 1 };
	return { app: text(json.app, 200) ?? '', screen, nodes, roots, truncated: truncated || stack.length > 0 };
}

module.exports = { readHierarchy, MAX_NODES };
