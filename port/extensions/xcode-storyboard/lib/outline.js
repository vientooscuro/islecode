'use strict';
// The document outline as Interface Builder shows it: scenes, then objects with the label Xcode gives them, constraints and
// segues. Pure functions over the model; the page draws the result.
const { inheritedItems, systemItem } = require('./main-menu');
const { attr, child } = require('./xml');
const { labelOf: classLabel, uikitName } = require('./schema');
const { frameOf, segues } = require('./model');
const { effectiveEntry, effectiveConstraint } = require('./variations');
const { readModifier, shortcutTitle } = require('./key-commands');
const { drawOf } = require('./draw');
const { simulatedBars } = require('./simulated-bars');
const { simulatedSize, simulatedSizeMode } = require('./simulated-size');
const { keyboardField } = require('./view-metrics');
const { textValue, imageValue } = require('./props');

const PLACEHOLDERS = { IBFirstResponder: 'First Responder', IBUnwindPlaceholder: 'Exit', IBFilesOwner: "File's Owner", IBProxy: 'Proxy' };
const GUIDES = {
	safeArea: 'Safe Area', topLayoutGuide: 'Top Layout Guide', bottomLayoutGuide: 'Bottom Layout Guide',
	keyboard: 'Keyboard Layout Guide', readableContent: 'Readable Content Guide',
	contentLayoutGuide: 'Content Layout Guide', frameLayoutGuide: 'Frame Layout Guide',
};
const ATTRIBUTES = { top: 'top', bottom: 'bottom', leading: 'leading', trailing: 'trailing', left: 'left', right: 'right', width: 'width', height: 'height', centerX: 'centerX', centerY: 'centerY', firstBaseline: 'firstBaseline', baseline: 'lastBaseline', lastBaseline: 'lastBaseline', leadingMargin: 'leadingMargin', trailingMargin: 'trailingMargin', topMargin: 'topMargin', bottomMargin: 'bottomMargin', centerXWithinMargins: 'centerXWithinMargins', centerYWithinMargins: 'centerYWithinMargins', notAnAttribute: '' };
const RELATIONS = { equal: '=', lessThanOrEqual: '≤', greaterThanOrEqual: '≥' };

/** The text a view shows, for its outline label: `Label - Hello`. */
function contentText(el, source) {
	const direct = textValue(el, source) ?? textValue(el, source, 'placeholder') ?? textValue(el, source, 'title') ?? imageValue(el)?.image;
	if (direct) {
		return direct;
	}
	const state = el.kids.find(kid => kid.t === 'e' && kid.name === 'state' && attr(kid, 'key') === 'normal');
	const configuration = el.kids.find(kid => kid.t === 'e' && kid.name === 'buttonConfiguration');
	return textValue(configuration, source, 'title') ?? textValue(state, source, 'title');
}

function nameOf(entry) {
	const el = entry.el;
	const userLabel = attr(el, 'userLabel');
	if (userLabel) {
		return userLabel;
	}
	switch (entry.kind) {
		case 'placeholder': {
			const key = attr(el, 'placeholderIdentifier');
			if (Object.hasOwn(PLACEHOLDERS, key)) return PLACEHOLDERS[key];
			return key ? 'External Object - ' + key : 'Placeholder';
		}
		case 'guide':
			return GUIDES[attr(el, 'key')] ?? 'Layout Guide';
		case 'controller':
			if (entry.reference) return entry.reference.identifier || entry.reference.storyboard || 'Storyboard Reference';
			return attr(el, 'customClass') ?? classLabel(entry.tag);
		default:
	}
	if (entry.tag === 'customObject') return attr(el, 'customClass') || classLabel(entry.tag);
	if (entry.tag === 'view' && attr(el, 'key') === 'view') {
		return 'View';
	}
	if (entry.id && entry.scene?.menu?.id === entry.id) return 'Main Menu';
	const base = classLabel(entry.tag);
	if (entry.tag === 'keyCommand') {
		const title = attr(el, 'discoverabilityTitle') || attr(el, 'actionName') || base;
		const input = attr(el, 'input');
		return input ? `${title} · ${shortcutTitle(input, bit => readModifier(el, bit))}` : title;
	}
	const representative = entry.tag === 'barButtonItemGroup' && entry.children.find(child => attr(child.el, 'key') === 'representativeItem');
	const text = contentText(representative ? representative.el : el, entry.source);
	return text ? `${base} - ${text.length > 40 ? `${text.slice(0, 40)}…` : text}` : base;
}

/** What a constraint's item is called: a view by its outline name, the superview by its role. */
function itemName(doc, constraint, id) {
	if (id === undefined) {
		return undefined;
	}
	const entry = doc.objects.get(id);
	if (!entry) {
		return '?';
	}
	if (entry === constraint.owner && entry.kind === 'view') {
		return 'Superview';
	}
	return nameOf(entry);
}

function constraintLabel(doc, constraint) {
	const first = `${itemName(doc, constraint, constraint.first ?? constraint.owner?.id) ?? '?'}.${ATTRIBUTES[constraint.firstAttribute] ?? constraint.firstAttribute}`;
	const relation = RELATIONS[constraint.relation] ?? '=';
	if (constraint.second === undefined) {
		return `${first} ${relation} ${constraint.constant}`;
	}
	const [left, right = '1'] = String(constraint.multiplier).split(':');
	const multiplier = Number(left) / Number(right);
	const second = `${itemName(doc, constraint, constraint.second)}.${ATTRIBUTES[constraint.secondAttribute] ?? constraint.secondAttribute}`;
	const times = multiplier === 1 || !Number.isFinite(multiplier) ? '' : ` × ${constraint.multiplier}`;
	const plus = constraint.constant === 0 ? '' : constraint.constant < 0 ? ` - ${-constraint.constant}` : ` + ${constraint.constant}`;
	return `${first} ${relation} ${second}${times}${plus}`;
}

function connectionLabel(doc, connection) {
	const target = connection.destination === undefined ? undefined : doc.objects.get(connection.destination);
	const constraint = doc.constraints.get(connection.destination);
	const to = target ? nameOf(target) : constraint ? constraintLabel(doc, constraint) : connection.destination === undefined ? '' : '?';
	switch (connection.kind) {
		case 'outlet':
			return `${connection.property} → ${to}`;
		case 'outletCollection':
			return `${connection.property}[] → ${to}`;
		case 'action':
			return `${connection.selector ?? '?'} → ${to} (${connection.eventType ?? ''})`.replace(' ()', '');
		case 'relationship':
			return `${connection.relationship ?? 'relationship'} → ${to}`;
		case 'segue':
			if (connection.segueKind === 'unwind') {
				const action = attr(connection.el, 'unwindAction') || '?';
				return `Unwind${connection.identifier ? ` "${connection.identifier}"` : ''} → ${to} (${action})`;
			}
			return `${connection.segueKind ?? 'segue'}${connection.identifier ? ` "${connection.identifier}"` : ''} → ${to}`;
		default:
			return `${connection.kind} → ${to}`;
	}
}

function sceneTitle(scene) {
	if (scene.menu) return nameOf(scene.menu) + ' Scene';
	const controller = scene.controller;
	const label = controller ? nameOf(controller) : undefined;
	if (controller?.reference) return label;
	return scene.xib ? scene.comment ?? 'Objects' : `${scene.comment ?? label ?? 'Scene'} Scene`;
}

/** The outline tree under one scene; every node carries only what the page needs. */
function sceneOutline(doc, scene, traits) {
	const node = source => {
		const entry = effectiveEntry(source, traits);
		const menu = scene.menu && ['command', 'menu', 'commandAlternate'].includes(entry.tag);
		const attributes = menu && child(entry.el, 'menuElementAttributes');
		const frame = entry.kind === 'view' || entry.kind === 'item' ? frameOf(entry.el) : undefined;
		return {
			id: entry.id,
			tag: entry.tag,
			slot: entry.kind === 'view' ? attr(entry.el, 'key') : undefined,
			parent: entry.parent?.id,
			excluded: !entry.installed || undefined,
			guide: entry.kind === 'guide' ? attr(entry.el, 'key') : undefined,
			kind: entry.kind,
			name: nameOf(entry),
			reference: entry.reference,
			cls: uikitName(entry.tag),
			title: menu ? contentText(entry.el, doc.text) : entry.tag === 'navigationItem' || entry.kind === 'controller' ? attr(entry.el, 'title') : undefined,
			menu: menu ? {
				inherited: inheritedItems(entry),
				system: systemItem(entry),
				state: attr(entry.el, 'menuElementState'),
				hidden: attributes && attr(attributes, 'hidden') === 'YES',
				disabled: attributes && attr(attributes, 'disabled') === 'YES',
				destructive: attributes && attr(attributes, 'destructive') === 'YES',
				action: entry.connections.find(c => c.kind === 'action')?.selector ?? attr(entry.el, 'actionName'),
			} : undefined,
			chrome: entry.kind === 'controller' ? {
				nav: attr(entry.el, 'navigationBarHidden') !== 'YES',
				tool: attr(entry.el, 'toolbarHidden') === 'NO',
				hideBottom: attr(entry.el, 'hidesBottomBarWhenPushed') === 'YES',
			} : undefined,
			frame: frame && [frame.x, frame.y, frame.width, frame.height],
			draw: frame || ['refreshControl', 'lookAroundViewController', 'navigationBar', 'tabBar', 'toolbar', 'tableViewSection', 'barButtonItem', 'tabBarItem', 'navigationItem'].includes(entry.tag) ? drawOf(entry) : undefined,
			constraints: entry.constraints.map(original => {
				const c = effectiveConstraint(original, traits);
				return {
					id: c.id, label: constraintLabel(doc, c), broken: Boolean((c.first && !doc.objects.has(c.first)) || (c.second && !doc.objects.has(c.second))),
					first: c.first ?? entry.id, firstAttribute: c.firstAttribute, second: c.second, secondAttribute: c.secondAttribute,
					relation: c.relation, multiplier: c.multiplier, priority: c.priority, constant: c.constant, isActive: c.isActive,
				};
			}),
			links: entry.connections.filter(c => c.kind === 'segue' || c.kind === 'relationship').map(c => ({ id: c.id, label: connectionLabel(doc, c), kind: c.segueKind, broken: c.destination !== undefined && !doc.objects.has(c.destination) })),
			children: entry.children.map(node),
		};
	};
	// A XIB can contain independent roots with different simulated metrics.
	const roots = scene.xib && scene.objects.filter(entry => entry.kind === 'view' || entry.kind === 'controller');
	const owner = scene.controller ?? (roots?.length === 1 ? roots[0] : undefined);
	const keyboard = keyboardField(doc, owner);
	const preferred = owner?.el.kids.find(kid => kid.t === 'e' && attr(kid, 'key') === 'contentSizeForViewInPopover');
	return {
		id: scene.id, title: sceneTitle(scene), comment: scene.comment, canvas: scene.canvas && { x: scene.canvas.x, y: scene.canvas.y },
		preferred: preferred && { width: Number(attr(preferred, 'width')), height: Number(attr(preferred, 'height')) },
		sizeMode: simulatedSizeMode(owner?.el), freeform: simulatedSize(owner?.el), bars: owner && simulatedBars(owner.el),
		keyboard: keyboard && (attr(owner.el, keyboard.attr) ?? keyboard.def),
		menu: scene.menu?.id, initialMenu: scene.menu && scene.menu.id === doc.initialMenu,
		initial: Boolean(scene.controller && scene.controller.id === doc.initialViewController), xib: scene.xib || undefined, objects: scene.objects.map(node),
	};
}

/** One canvas per visual XIB root. File's Owner and other shared objects stay in the first outline. */
function documentScenes(doc) {
	if (doc.kind === 'storyboard') {
		return doc.scenes;
	}
	const objects = doc.root.kids.find(kid => kid.t === 'e' && kid.name === 'objects');
	if (!objects) return [];
	const base = { el: objects, id: 'xib', objects: doc.topLevel, comment: 'Objects', xib: true };
	const roots = doc.topLevel.filter(entry => entry.kind === 'view' || entry.kind === 'controller');
	if (roots.length < 2) return [base];
	const shared = doc.topLevel.filter(entry => entry.kind !== 'view' && entry.kind !== 'controller');
	return roots.map((root, index) => {
		const point = root.el.kids.find(k => k.t === 'e' && k.name === 'point' && attr(k, 'key') === 'canvasLocation');
		const x = point && Number(attr(point, 'x')), y = point && Number(attr(point, 'y'));
		return {
			...base, id: `xib-${root.id}`, comment: nameOf(root), objects: index ? [root] : [...shared, root],
			canvas: Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined,
		};
	});
}

/** Segue arrows between scenes for the canvas, with the kind and identifier to label them. */
function segueArrows(doc) {
	return segues(doc).filter(s => s.fromScene && s.toScene && s.fromScene !== s.toScene).map(s => ({ id: s.connection.id, kind: s.connection.segueKind ?? 'segue', identifier: s.connection.identifier, from: s.fromScene.id, to: s.toScene.id, fromObject: s.from.id, relationship: s.connection.kind === 'relationship' }));
}

module.exports = { documentScenes, nameOf, constraintLabel, connectionLabel, sceneOutline, sceneTitle, segueArrows };
