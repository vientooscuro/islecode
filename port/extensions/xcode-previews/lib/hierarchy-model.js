'use strict';
// The hierarchy file the kit wrote, read as untrusted data: bounded depth and size, every field type-checked,
// strings cut, image names restricted to "<number>.png". The result is a flat list the page can virtualize.
const MAX_NODES = 8000;
const MAX_CONSTRAINTS = 8192;
const MAX_DEPTH = 300;
const MAX_TEXT = 512;

const text = (value, max = MAX_TEXT) => (typeof value === 'string' ? value.slice(0, max) : undefined);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const box = value => (Array.isArray(value) && value.length === 4 && value.every(finite) ? value : [0, 0, 0, 0]);
const num = (value, fallback = 0) => (finite(value) ? value : fallback);
const address = value => typeof value === 'string' && /^0x[0-9a-f]{1,16}$/.test(value) ? value : undefined;
const itemAddress = value => /(?:^| )(0x[0-9a-f]{1,16})$/.exec(value)?.[1];
const attribute = value => Number.isInteger(value) && value >= 0 && value <= 20 ? value : undefined;

function cleanList(list, pick, limit) {
	return Array.isArray(list) ? list.slice(0, limit).map(item => (item && typeof item === 'object' ? pick(item) : undefined)).filter(Boolean) : [];
}

const cleanProperty = item => (typeof item.name === 'string' && ['string', 'boolean', 'number'].includes(typeof item.value) ? { name: text(item.name, 128), value: text(String(item.value), 1024) } : undefined);

const cleanConstraint = item => ({
	address: address(item.address),
	description: text(item.description, 1024) ?? '',
	first: typeof item.first === 'string' && item.first.length <= 160 ? item.first : '',
	firstAttribute: attribute(item.firstAttribute),
	firstGuideOwner: address(item.firstGuideOwner),
	relation: [-1, 0, 1].includes(item.relation) ? item.relation : undefined,
	second: typeof item.second === 'string' && item.second.length <= 160 ? item.second : '',
	secondAttribute: attribute(item.secondAttribute),
	secondGuideOwner: address(item.secondGuideOwner),
	constant: finite(item.constant) ? item.constant : undefined,
	multiplier: finite(item.multiplier) ? item.multiplier : undefined,
	priority: finite(item.priority) ? item.priority : undefined,
	active: typeof item.active === 'boolean' ? item.active : undefined,
	identifier: text(item.identifier, 160),
});

// Compare only required bounds on the same expression. A >= mB + c also bounds B <= A/m - c/m.
function recordBound(bounds, item, ref) {
	let { multiplier, constant, relation } = item;
	const first = itemAddress(item.first);
	const second = itemAddress(item.second);
	if (!item.active || item.priority !== 1000 || !first || !item.firstAttribute || !(multiplier > 0) || constant === undefined || relation === undefined) return;
	let left = first + '.' + item.firstAttribute;
	let right = '';
	if (second && item.secondAttribute) {
		right = second + '.' + item.secondAttribute;
		if (right < left) {
			[left, right] = [right, left];
			constant = -constant / multiplier;
			relation = -relation;
			multiplier = 1 / multiplier;
			if (!finite(constant) || !finite(multiplier)) return;
		}
	} else if (item.second !== '-' || item.secondAttribute !== 0 || ![7, 8].includes(item.firstAttribute)) {
		return;
	}
	const key = left + '/' + right + '/' + multiplier;
	const range = bounds.get(key) ?? { items: [] };
	const bound = { item, ref, constant, relation };
	if (relation >= 0 && (!range.lower || constant > range.lower.constant)) range.lower = bound;
	if (relation <= 0 && (!range.upper || constant < range.upper.constant)) range.upper = bound;
	range.items.push(bound);
	bounds.set(key, range);
}

function unique(map, key, value) {
	if (key) map.set(key, map.has(key) ? undefined : value);
}

// Addresses are snapshot-local. Only unique views in this window can be navigation targets.
function linkWindow(nodes, window) {
	const views = new Map();
	const installed = new Map();
	const affecting = new Map();
	const bounds = new Map();
	let clipped = false;
	for (const node of window) {
		if (node.kind === 'view') unique(views, node.address, node.id);
		if (node.layoutConstraints.length) affecting.set(node.id, new Set(node.layoutConstraints.map(item => item.address).filter(Boolean)));
		node.constraints.forEach((item, index) => {
			item.owner = node.id;
			unique(installed, item.address, node.id);
			recordBound(bounds, item, { node: node.id, index });
		});
	}
	const root = (value, source) => {
		const id = views.get(value);
		return id !== source && nodes[id]?.controllerRoot === id ? id : undefined;
	};
	const endpoint = (name, guideOwner) => {
		const pointer = itemAddress(name);
		return pointer && views.get(guideOwner ?? pointer);
	};
	for (const node of window) {
		node.windowRoot = root(node.windowRoot, node.id);
		node.parentControllerRoot = root(node.parentControllerRoot, node.id);
		node.layoutConstraints.forEach((item, index) => {
			item.owner = installed.get(item.address);
			recordBound(bounds, item, { node: node.id, index, layout: true });
		});
		for (const [index, item] of [...node.constraints, ...node.layoutConstraints].entries()) {
			item.firstNode = endpoint(item.first, item.firstGuideOwner);
			item.secondNode = endpoint(item.second, item.secondGuideOwner);
			if (index >= node.constraints.length) continue;
			for (const id of new Set([item.firstNode, item.secondNode])) {
				if (id === undefined || id === node.id || affecting.get(id)?.has(item.address)) continue;
				const related = nodes[id].relatedConstraints;
				if (related.length < 80) related.push({ node: node.id, index });
				else clipped = true;
			}
		}
	}
	for (const { lower, upper, items } of bounds.values()) {
		if (!lower || !upper || lower.constant <= upper.constant + 1e-6) continue;
		for (const { item, ref, constant, relation } of items) {
			if (relation >= 0 && constant > upper.constant + 1e-6) item.conflictWith = upper.ref;
			else if (relation <= 0 && constant < lower.constant - 1e-6) item.conflictWith = lower.ref;
			if (item.conflictWith) item.conflict = nodes[ref.node].conflict = true;
		}
	}
	for (const node of window) {
		if (node.relatedConstraints.some(ref => nodes[ref.node].constraints[ref.index].conflict)) node.conflict = true;
	}
	return clipped;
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
	let remaining = MAX_CONSTRAINTS;
	function readConstraints(list, limit) {
		if (!Array.isArray(list)) return [];
		const count = Math.min(list.length, limit, remaining);
		if (count < list.length) truncated = true;
		remaining -= count;
		return cleanList(list, cleanConstraint, count);
	}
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
		const kind = ['view', 'layer', 'accessibility'].includes(node.kind) ? node.kind : 'view';
		const controller = kind === 'view' ? text(node.controller, 200) : undefined;
		const controllerRoot = controller ? (node.isControllerView === true ? id : undefined) : nodes[parent]?.controllerRoot;
		const constraints = readConstraints(node.constraints, 100);
		const seen = new Set(constraints.map(item => item.address));
		const layoutConstraints = readConstraints(node.layoutConstraints, 80).filter(item => {
			if (!item.address) return true;
			if (seen.has(item.address)) return false;
			seen.add(item.address);
			return true;
		});
		const count = Math.min(children.length, 5000, Math.max(0, MAX_NODES - nodes.length - stack.length - 1));
		if (count < children.length) truncated = true;
		nodes.push({
			id, sourceId: num(node.id, id), parent, depth,
			kind,
			class: text(node.class, 200) ?? '?',
			address: address(node.address),
			frame: box(node.frame), bounds: box(node.bounds), windowFrame: box(node.windowFrame),
			alpha: num(node.alpha, 1), hidden: node.hidden === true, clips: node.clips === true, opaque: node.opaque === true,
			interaction: node.interaction === true, tag: num(node.tag),
			accessibilityId: text(node.accessibilityId, 200), accessibilityLabel: text(node.accessibilityLabel, 300),
			background: text(node.background, 16), tint: text(node.tint, 16), controller: controller ?? nodes[parent]?.controller, controllerRoot,
			windowRoot: parent === -1 ? address(node.windowRootView) : undefined,
			parentControllerRoot: controllerRoot === id ? address(node.parentControllerView) : undefined,
			ambiguous: node.ambiguous === true, image,
			windowLevel: finite(node.windowLevel) ? node.windowLevel : undefined, isKey: node.isKey === true ? true : undefined,
			layer: cleanLayer(node.layer),
			properties: cleanList(node.properties, cleanProperty, 60),
			constraints, layoutConstraints, relatedConstraints: [], conflict: false,
			childCount: count,
		});
		if (parent === -1) {
			roots.push(id);
		}
		for (let index = count - 1; index >= 0; index--) {
			stack.push({ node: children[index], parent: id, depth: depth + 1 });
		}
	}
	roots.forEach((start, index) => {
		if (linkWindow(nodes, nodes.slice(start, roots[index + 1]))) truncated = true;
	});
	const screen = json.screen && finite(json.screen.width) && finite(json.screen.height) ? { width: json.screen.width, height: json.screen.height, scale: num(json.screen.scale, 1) } : { width: 0, height: 0, scale: 1 };
	return { app: text(json.app, 200) ?? '', screen, nodes, roots, truncated: truncated || stack.length > 0 };
}

module.exports = { readHierarchy, MAX_NODES, MAX_CONSTRAINTS };
