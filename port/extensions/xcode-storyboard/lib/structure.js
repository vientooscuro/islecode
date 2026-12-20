'use strict';
// Edits that change the shape of the document: adding, deleting, duplicating, reordering, embedding and moving views, and
// adding constraints. Each returns text edits for the opened document and throws a message the user can read.
const xml = require('./xml');
const { newId, ibNumber, rectAttrs } = require('./format');
const { ambiguousIds, constraintScope } = require('./constraint-fields');
const { editableReference, frameOf, openDocument } = require('./model');
const { pinGuides } = require('./layout-guides');
const { gestureKinds } = require('./gestures');
const { make, KINDS, VIEW_KINDS, GESTURE_KINDS, SIZES, titleItem, cellSpec } = require('./library');
const { addScene, SCENE_KINDS, sceneKinds, idFactory, insertSpec } = require('./scenes');
const { editableXib, rootSpec, checkRootDeletion } = require('./xib');
const { tableModes, changeTableMode, prototypeHost, staticHost, canReorderTableItem } = require('./table');
const { CELL_REFS, slotOf } = require('./cell-fields');
const { collectionContent, isCollectionContent } = require('./collection-cell');
const { buttonGroup } = require('./button-groups');
const { memberships, structuralMask } = require('./variations');
const { ITEM_CONTROLLERS } = require('./schema');
const { newKeyCommand, isKeyCommand } = require('./key-commands');
const { newAlternate, isAlternate } = require('./command-alternates');
const { need, finite } = require('./edit');

const { attr, child } = xml;
const EDGES = ['top', 'bottom', 'leading', 'trailing', 'left', 'right'];
const SIZE_ATTRS = ['width', 'height'];
const ALIGN_ATTRS = ['top', 'bottom', 'leading', 'trailing', 'left', 'right', 'centerX', 'centerY', 'firstBaseline', 'baseline'];

const HOSTS = new Set(['view', 'window', 'stackView', 'scrollView', 'tableViewCellContentView', 'collectionReusableView']);
const CONTENT_HOSTS = new Set(['tableViewCell', 'visualEffectView']);
const LAUNCH_KINDS = new Set(['view', 'label', 'imageView', 'stackView', 'visualEffectView', 'progressView', 'activityIndicatorView']);
// ibtool accepts some iOS views in Apple TV files even though their classes are absent from the tvOS SDK.
const IOS_ONLY_VIEWS = new Set([
	'switch', 'slider', 'stepper', 'datePicker', 'pickerView', 'toolbar', 'colorWell', 'wkWebView',
	'pasteControl', 'clLocationButton', 'arscnView', 'arskView', 'roomCaptureView',
]);
const ACCESSORIES = ['navigationItem', 'barButtonItem', 'tabBarItem', 'menu', 'command'];

const viewEntry = (doc, id) => {
	const entry = need(doc.objects.get(id), 'The object is gone.');
	if (entry.kind !== 'view' || !frameOf(entry.el)) {
		throw new Error('This is not a view.');
	}
	return entry;
};

const rootOf = entry => {
	if (entry.reference) return;
	return entry.kind === 'controller' ? entry.children.find(kid => kid.kind === 'view' && attr(kid.el, 'key') === 'view') : entry;
};
const named = (el, key) => xml.elements(el).find(kid => attr(kid, 'key') === key);
const contentOf = (doc, entry) => {
	if (entry?.kind !== 'view') return;
	if (entry.tag === 'collectionViewCell') return collectionContent(doc, entry);
	if (isCollectionContent(entry)) return collectionContent(doc, entry.parent) === entry ? entry : undefined;
	if (HOSTS.has(entry.tag)) return entry;
	if (!CONTENT_HOSTS.has(entry.tag)) return;
	const el = named(entry.el, 'contentView');
	if (!el || !['view', 'tableViewCellContentView'].includes(el.name)) return;
	return entry.children.find(kid => kid.el === el) ?? { ...entry, el, tag: el.name };
};

function containerOf(doc, id) {
	const entry = need(doc.objects.get(id), 'The object is gone.');
	return need(contentOf(doc, rootOf(entry)), 'This object cannot contain views.');
}

const BEFORE_SUBVIEWS = ['viewLayoutGuide', 'keyboardLayoutGuide', 'color', 'constraints', 'variation', 'userDefinedRuntimeAttributes', 'connections', 'fontDescription'];
const BEFORE_LINKS = ['userDefinedRuntimeAttributes', 'connections', 'variation'];

function before(doc, parent, spec, names = BEFORE_LINKS) {
	const index = xml.elements(parent).findIndex(kid => names.includes(kid.name));
	return insertSpec(doc, parent, spec, index === -1 ? undefined : index);
}

function insertIn(doc, el, key, spec, at, names) {
	const holders = xml.childrenNamed(el, key);
	if (holders.length > 1) throw new Error('This object has more than one matching collection.');
	if (holders.length) return insertSpec(doc, holders[0], spec, at);
	return before(doc, el, { name: key, kids: [spec] }, names);
}

function insertSubview(doc, parent, spec, at) {
	return insertIn(doc, parent.el, 'subviews', spec, at, BEFORE_SUBVIEWS);
}

function availableBarSlot(entry) {
	return ['rightBarButtonItem', 'leftBarButtonItem'].find(key => !named(entry.el, key) && !named(entry.el, key + 's') && !child(entry.el, key + 's'));
}

const tableController = entry => entry.tag === 'tableViewController' ? entry : entry.parent?.tag === 'tableViewController' ? entry.parent : undefined;
const objectList = (doc, entry) => doc.kind === 'xib' ? child(doc.root, 'objects') : entry.scene && child(entry.scene.el, 'objects');

function repeated(entry) {
	for (let current = entry; current; current = current.parent) {
		if (['tableViewCell', 'collectionViewCell', 'collectionReusableView'].includes(current.tag)) return true;
	}
	return false;
}

/** Top-level XIB objects are independent of the selection and of File's Owner. */
function topLevelKinds(doc) {
	if (!editableXib(doc)) return [];
	if (doc.launchScreen) return doc.topLevel.every(entry => entry.kind === 'placeholder') ? ['view'] : [];
	const kinds = ['view', 'window', 'customObject', ...sceneKinds(doc).filter(kind => kind !== 'viewControllerPlaceholder'),
		'tableViewCell', 'collectionViewCell', 'collectionReusableView'];
	if (doc.platform !== 'tvos') kinds.push('refreshControl');
	for (const kind of VIEW_KINDS) {
		if (kind !== 'view' && kind !== 'containerView' && !(doc.platform === 'tvos' && IOS_ONLY_VIEWS.has(kind))) kinds.push(kind);
	}
	return kinds;
}

function addTopLevel(doc, kind) {
	if (!topLevelKinds(doc).includes(kind)) throw new Error('This object cannot be added at the top level of this XIB.');
	const nextId = idFactory(doc);
	const id = nextId();
	const spec = rootSpec(doc, kind, id, nextId);
	return { edits: insertIn(doc, doc.root, 'objects', spec, undefined, ['resources']), id };
}

/** Exact targets for both the palette and host-side validation. A layout object is never a drop target. */
function kindsFor(doc, id) {
	const selected = doc.objects.get(id);
	if (!selected || selected.reference || !doc.supported || doc.duplicates?.includes(id)) return [];
	const entry = rootOf(selected);
	const result = [];
	if (contentOf(doc, entry)) {
		for (const kind of VIEW_KINDS) {
			if (doc.platform === 'tvos' && IOS_ONLY_VIEWS.has(kind)) continue;
			if (kind === 'containerView' && (doc.kind !== 'storyboard' || !entry.scene || repeated(entry))) continue;
			if (!doc.launchScreen || LAUNCH_KINDS.has(kind)) result.push(kind);
		}
	}
	if (doc.launchScreen) return result;
	if (newKeyCommand(doc, selected)) result.push('keyCommand');
	if (doc.kind === 'storyboard' && selected.scene?.controller === selected && ITEM_CONTROLLERS.includes(selected.tag) &&
		!child(selected.el, 'navigationItem') && !named(selected.el, 'navigationItem') && attr(selected.el, 'navigationItem') === undefined) {
		result.push('navigationItem');
	}
	if (!entry) return result;
	if (entry.kind === 'view' && objectList(doc, entry)) result.push(...gestureKinds(doc));
	if (entry.tag === 'tableView' || entry.tag === 'collectionView') {
		if (prototypeHost(doc, entry)) {
			result.push(entry.tag === 'tableView' ? 'tableViewCell' : 'collectionViewCell');
		}
		if (staticHost(doc, entry)) result.push('tableViewSection');
		const controller = tableController(entry);
		if (controller && doc.platform !== 'tvos' && !child(controller.el, 'refreshControl')) result.push('refreshControl');
	}
	if (entry.tag === 'tableViewSection' && staticHost(doc, entry)) result.push('tableViewCell');
	if (entry.tag === 'navigationItem' && availableBarSlot(entry)) result.push('barButtonItem');
	if (entry.tag === 'toolbar') result.push('barButtonItem');
	// Controller-owned bars get their items from the child controllers instead of an <items> list.
	if (entry.tag === 'navigationBar' && entry.parent?.tag !== 'navigationController') result.push('navigationItem');
	if (entry.tag === 'tabBar' && entry.parent?.tag !== 'tabBarController') result.push('tabBarItem');
	if (entry.tag === 'menu') result.push('menu', 'command');
	if (entry.tag === 'command' && newAlternate(doc, entry)) result.push('commandAlternate');
	if (['button', 'barButtonItem'].includes(entry.tag) && !child(entry.el, 'menu') && !named(entry.el, 'menu') && !['flexibleSpace', 'fixedSpace'].includes(attr(entry.el, 'systemItem'))) result.push('menu');
	return result;
}

function insertGesture(doc, entry, kind, id, nextId) {
	const link = { name: 'outletCollection', attrs: [['property', 'gestureRecognizers'], ['destination', id], ['appends', 'YES'], ['id', nextId()]] };
	const edits = insertIn(doc, entry.el, 'connections', link, undefined, ['variation']);
	edits.push(...insertSpec(doc, objectList(doc, entry), { name: kind, attrs: [['id', id]] }));
	if (attr(entry.el, 'userInteractionEnabled') === 'NO' || (['label', 'imageView'].includes(entry.tag) && attr(entry.el, 'userInteractionEnabled') === undefined)) {
		edits.push(...xml.setAttr(doc.xml, entry.el, 'userInteractionEnabled', 'YES'));
	}
	return edits;
}

function insertCell(doc, entry, kind, id, nextId) {
	if (entry.tag === 'tableViewSection') {
		const spec = cellSpec(kind, id, nextId, undefined, frameOf(entry.parent.el)?.width || 320);
		return insertIn(doc, entry.el, 'cells', spec);
	}
	const table = kind === 'tableViewCell';
	const prefix = table ? 'Cell' : 'Item';
	const used = new Set(entry.children.map(kid => attr(kid.el, 'reuseIdentifier')));
	let identifier = prefix;
	for (let n = 2; used.has(identifier); n++) identifier = prefix + n;
	const spec = cellSpec(kind, id, nextId, identifier, frameOf(entry.el)?.width || 320);
	const edits = insertIn(doc, entry.el, table ? 'prototypes' : 'cells', spec);
	if (attr(entry.el, 'dataMode') === undefined) edits.push(...xml.setAttr(doc.xml, entry.el, 'dataMode', 'prototypes'));
	return edits;
}

function insertAccessory(doc, entry, kind, id, nextId) {
	const titles = { barButtonItem: 'Item', tabBarItem: 'Item', navigationItem: 'Title', menu: 'Menu', command: 'Action' };
	const spec = titleItem(kind, titles[kind], id);
	if (kind === 'menu') spec.kids = [{ name: 'children', kids: [titleItem('command', 'Action', nextId())] }];
	if (entry.tag === 'menu') return insertIn(doc, entry.el, 'children', spec);
	if (kind === 'menu') {
		spec.attrs.unshift(['key', 'menu']);
		const edits = before(doc, entry.el, spec, ['state', 'buttonConfiguration', ...BEFORE_LINKS]);
		if (entry.tag === 'button' && attr(entry.el, 'showsMenuAsPrimaryAction') === undefined) {
			edits.push(...xml.setAttr(doc.xml, entry.el, 'showsMenuAsPrimaryAction', 'YES'));
		}
		return edits;
	}
	if (entry.tag === 'navigationItem') {
		spec.attrs.unshift(['key', availableBarSlot(entry)]);
		return before(doc, entry.el, spec);
	}
	return insertIn(doc, entry.el, 'items', spec);
}

function addObject(doc, parentId, kind, at = {}) {
	if (!KINDS.includes(kind)) throw new Error('Unknown object.');
	const selected = need(doc.objects.get(parentId), 'The object is gone.');
	if (!kindsFor(doc, parentId).includes(kind)) throw new Error('This object cannot contain the selected component.');
	const entry = rootOf(selected);
	const nextId = idFactory(doc);
	const id = nextId();
	if (kind === 'commandAlternate') {
		const spec = newAlternate(doc, entry);
		spec.attrs.push(['id', id]);
		return { edits: insertIn(doc, entry.el, 'alternates', spec), id };
	}
	if (kind === 'keyCommand') {
		const spec = newKeyCommand(doc, selected);
		spec.attrs.push(['id', id]);
		return { edits: insertIn(doc, selected.el, 'keyCommands', spec), id };
	}
	if (kind === 'navigationItem' && selected.kind === 'controller') {
		const spec = titleItem(kind, attr(selected.el, 'title') || 'Title', id);
		spec.attrs.unshift(['key', kind]);
		return { edits: before(doc, selected.el, spec), id };
	}
	if (GESTURE_KINDS.includes(kind)) return { edits: insertGesture(doc, entry, kind, id, nextId), id };
	if (ACCESSORIES.includes(kind)) return { edits: insertAccessory(doc, entry, kind, id, nextId), id };
	if (kind === 'tableViewSection') return { edits: insertIn(doc, entry.el, 'sections', { name: kind, attrs: [['id', id]] }), id };
	if (kind === 'tableViewCell' || kind === 'collectionViewCell') return { edits: insertCell(doc, entry, kind, id, nextId), id };
	if (kind === 'refreshControl') {
		const frame = { x: 0, y: -60, width: frameOf(entry.el)?.width || 320, height: 60 };
		const spec = { name: kind, attrs: [['key', kind], ['contentMode', 'scaleToFill'], ['id', id]], kids: [
			{ name: 'rect', attrs: [['key', 'frame'], ...rectAttrs(frame)] }, { name: 'autoresizingMask', attrs: [['key', 'autoresizingMask']] },
		] };
		return { edits: before(doc, tableController(entry).el, spec), id };
	}
	const parent = containerOf(doc, parentId);
	const position = { x: finite(at.x ?? 20, 'X'), y: finite(at.y ?? 20, 'Y') };
	const options = { platform: doc.platform, prototypes: doc.kind === 'storyboard' };
	const edits = [];
	if (kind === 'containerView') {
		const [width, height] = SIZES.containerView;
		const embedded = addScene(doc, 'viewController', nextId, { width, height });
		options.destination = embedded.id;
		edits.push(...embedded.edits);
	}
	const spec = make(kind, id, position, nextId, options);
	if (parent.tag === 'stackView') spec.attrs = spec.attrs.filter(([name]) => name !== 'fixedFrame');
	return { edits: [...edits, ...insertSubview(doc, parent, spec)], id };
}

/** Elements under `el` (inclusive) that carry ids, for deletion bookkeeping. */
function idsUnder(el) {
	const out = new Set();
	const stack = [el];
	while (stack.length) {
		const current = stack.pop();
		const id = attr(current, 'id');
		if (id !== undefined) {
			out.add(id);
		}
		for (const kid of xml.elements(current)) {
			stack.push(kid);
		}
	}
	return out;
}

const isInside = (el, ancestor) => {
	for (let current = el; current; current = current.parent) {
		if (current === ancestor) {
			return true;
		}
	}
	return false;
};

/** Removes elements, collapsing a container whose every element goes (so the result has no empty <constraints/>). */
function removeMany(doc, elements) {
	const byContainer = new Map();
	for (const el of elements) {
		(byContainer.get(el.parent) ?? byContainer.set(el.parent, []).get(el.parent)).push(el);
	}
	const edits = [];
	for (const [container, items] of byContainer) {
		const all = xml.elements(container);
		if (all.length === items.length && !container.attrs.length &&
			['constraints', 'connections', 'subviews', 'userDefinedRuntimeAttributes', 'cells', 'prototypes', 'items', 'children', 'leftBarButtonItems', 'rightBarButtonItems', 'toolbarItems', 'keyCommands', 'alternates'].includes(container.name) &&
			container.kids.every(kid => kid.t === 'e' || (kid.t === 't' && !doc.text.slice(kid.s, kid.e).trim()))) {
			edits.push(...xml.removeElement(doc.xml, container));
		} else {
			for (const item of items) {
				edits.push(...xml.removeElement(doc.xml, item));
			}
		}
	}
	return edits;
}

function externalConstraints(doc, target, ids) {
	return [...doc.constraints.values()].filter(c => !isInside(c.el, target) && (ids.has(c.first) || ids.has(c.second)));
}

function segueAndTriggers(el) {
	return [el, ...xml.childrenNamed(el, 'segue').filter(kid => ['commit', 'preview'].includes(attr(kid, 'key')))];
}

// A constraint can be referenced both by its owner's Installed masks and by outlets elsewhere.
// Batch removals so the last two references in one container remove that container just once.
function removeReferences(doc, constraints, { gone = new Set(), target, moving } = {}) {
	const doomed = [];
	const owners = new Set();
	for (const constraint of constraints) {
		doomed.push(constraint.el);
		owners.add(constraint.el.parent.parent);
		gone.add(constraint.id);
	}
	for (const owner of owners) {
		for (const { items } of memberships(owner, 'constraints', gone)) doomed.push(...items);
	}
	if (target?.parent?.name === 'subviews') {
		for (const { items } of memberships(target.parent.parent, 'subviews', gone)) doomed.push(...items);
	}
	for (const connection of doc.connections.values()) {
		if (target && isInside(connection.el, target)) continue;
		if (gone.has(connection.destination)) {
			if (moving && isInside(connection.el, moving)) throw new Error('Remove the outlet to the external constraint before moving this view.');
			doomed.push(connection.el);
		} else if (connection.el.name === 'segue') {
			for (const el of segueAndTriggers(connection.el)) {
				if (gone.has(attr(el, 'destination'))) throw new Error('Change the Preview or Commit destination before deleting this scene.');
				if (['popoverAnchorView', 'popoverAnchorBarButtonItem'].some(key => gone.has(attr(el, key)))) {
					throw new Error('Change the popover anchor in Connections before deleting this object.');
				}
				for (const list of xml.childrenNamed(el, 'popoverPassthroughViews')) {
					if (xml.elements(list).some(kid => gone.has(attr(kid, 'reference')))) {
						throw new Error('Remove the passthrough view in Connections before deleting this object.');
					}
				}
			}
		}
	}
	return removeMany(doc, doomed);
}

function removeConstraint(doc, id) {
	const constraint = need(doc.constraints.get(id), 'The constraint is gone.');
	if (doc.objects.has(id) || doc.connections.has(id) ||
		[...doc.objects.values()].some(entry => entry.constraints.some(c => c.id === id && c !== constraint))) {
		throw new Error('The constraint identifier is ambiguous.');
	}
	return removeReferences(doc, [constraint]);
}

/** Deletes a view (or a scene's controller with its scene), with the constraints and connections that point at it. */
function deleteObject(doc, id) {
	const entry = need(doc.objects.get(id), 'The object is gone.');
	if (entry.reference && !editableReference(doc, entry)) throw new Error('Select a unique reference in a standard storyboard.');
	if (entry.tag === 'tableViewCellContentView') throw new Error('A table cell needs its content view.');
	if (isCollectionContent(entry)) throw new Error('A collection cell needs its content view.');
	const commandItem = isKeyCommand(doc, entry) || isAlternate(doc, entry);
	const xibRoot = doc.kind === 'xib' && !entry.parent && doc.topLevel.includes(entry);
	const scene = !xibRoot && entry.kind === 'controller';
	const target = scene ? need(entry.scene, 'This controller has no scene.').el : entry.el;
	if (!commandItem && !(xibRoot && entry.tag === 'customObject') && entry.kind !== 'controller' && entry.kind !== 'view' && !GESTURE_KINDS.includes(entry.tag) && !ACCESSORIES.includes(entry.tag) &&
		!(entry.tag === 'tableViewSection' && staticHost(doc, entry))) {
		throw new Error('This object cannot be deleted here.');
	}
	const gone = idsUnder(target);
	if (xibRoot) {
		if (ambiguousIds(doc).has(id)) throw new Error('This XIB identifier is ambiguous.');
		checkRootDeletion(doc, entry, gone);
	}
	const edits = removeReferences(doc, externalConstraints(doc, target, gone), { gone, target });
	const slot = slotOf(entry);
	if (slot) for (const key of slot.keys) edits.push(...xml.removeAttr(doc.xml, slot.cell.el, key));
	if (commandItem || (entry.tag === 'barButtonItem' && buttonGroup(doc, entry.parent, target.parent.name)?.grouped)) edits.push(...removeMany(doc, [target]));
	else edits.push(...xml.removeElement(doc.xml, target, { withComment: scene }));
	if (scene && doc.initialViewController === id) {
		edits.push(...xml.removeAttr(doc.xml, doc.root, 'initialViewController'));
	}
	return edits;
}

/** The source text of `el` with fresh ids, internal references remapped and its connections dropped. */
function cloneText(doc, el, offset) {
	const slice = doc.text.slice(el.s, el.e);
	const sub = openDocumentLike(slice);
	const nextId = idFactory(doc);
	const map = new Map();
	const walk = [sub.root];
	while (walk.length) {
		const current = walk.pop();
		if (current.name === 'containerView') throw new Error('A container view needs its own embedded scene. Add a new container view.');
		const id = attr(current, 'id');
		if (id !== undefined) {
			if (map.has(id)) throw new Error('The view contains duplicate identifiers.');
			map.set(id, nextId());
		}
		walk.push(...xml.elements(current));
	}
	const edits = [];
	const all = [sub.root];
	while (all.length) {
		const current = all.pop();
		if (current.name === 'connections') {
			edits.push(...xml.removeElement(sub, current));
			continue;
		}
		for (const a of current.attrs) {
			const maskItem = a.n === 'reference' && ['include', 'exclude'].includes(current.name) && current.parent?.name === 'mask';
			const cellRef = current.name === 'tableViewCell' && CELL_REFS.includes(a.n);
			if ((maskItem || cellRef || ['id', 'firstItem', 'secondItem', 'tableViewCell'].includes(a.n)) && map.has(a.v)) {
				edits.push({ start: a.vs, end: a.ve, text: map.get(a.v) });
			}
		}
		all.push(...xml.elements(current));
	}
	const frame = frameOf(sub.root);
	if (frame && offset) {
		edits.push({ start: frame.el.attrs.find(a => a.n === 'x').vs, end: frame.el.attrs.find(a => a.n === 'x').ve, text: ibNumber(frame.x + offset) });
		edits.push({ start: frame.el.attrs.find(a => a.n === 'y').vs, end: frame.el.attrs.find(a => a.n === 'y').ve, text: ibNumber(frame.y + offset) });
	}
	const text = xml.applyEdits(slice, edits.filter((edit, index, list) => list.findIndex(other => other.start === edit.start && other.end === edit.end) === index));
	return { id: map.get(attr(el, 'id')), text };
}

function openDocumentLike(slice) {
	const parsed = xml.parse(slice);
	return { text: slice, root: parsed.root, xml: parsed };
}

function subviewMasks(doc, holder, ids) {
	const selected = new Set(ids);
	if (selected.size !== ids.length || ids.some(id => doc.duplicates?.includes(id) || doc.constraints.has(id) || doc.connections.has(id))) {
		throw new Error('The view identifier is ambiguous.');
	}
	return holder.name === 'subviews' ? memberships(holder.parent, 'subviews', selected) : [];
}

const maskItem = (item, id = attr(item, 'reference')) => ({ name: item.name, attrs: [['reference', id]] });
const maskSpec = group => ({ name: 'mask', attrs: [['key', 'subviews']], kids: group.items.map(item => maskItem(item)) });
const variationSpec = group => ({ name: 'variation', attrs: [['key', group.key]], kids: [maskSpec(group)] });
const detachMasks = (doc, groups) => groups.flatMap(group => group.items.flatMap(item => xml.removeElement(doc.xml, item)));

function duplicate(doc, id) {
	const entry = viewEntry(doc, id);
	if (entry.el.parent.name !== 'subviews' && !(doc.kind === 'xib' && entry.el.parent.name === 'objects')) {
		throw new Error('Add another cell or item from the object library.');
	}
	const siblings = xml.elements(entry.el.parent);
	const index = siblings.indexOf(entry.el);
	const indent = xml.indentOf(doc.text, entry.el) ?? '';
	const groups = subviewMasks(doc, entry.el.parent, [id]);
	const copy = cloneText(doc, entry.el, 10);
	const edits = xml.insertChild(doc.xml, entry.el.parent, indent + copy.text, index + 1);
	for (const { mask, items } of groups) {
		edits.push(...insertSpec(doc, mask, maskItem(items[0], copy.id), xml.elements(mask).indexOf(items[0]) + 1));
	}
	return edits;
}

/** Moves a view within its siblings: 'forward', 'backward', 'front' or 'back' (the last sibling is drawn on top). */
function reorder(doc, id, direction) {
	const selected = doc.objects.get(id);
	const button = selected?.tag === 'barButtonItem' && buttonGroup(doc, selected.parent, selected.el.parent.name)?.grouped;
	const orderedItem = button || canReorderTableItem(doc, selected);
	const entry = orderedItem ? selected : viewEntry(doc, id);
	const holder = entry.el.parent;
	if (!orderedItem && holder.name !== 'subviews') {
		throw new Error('Only sibling views, rows or sections can change order.');
	}
	const siblings = xml.elements(holder);
	const index = siblings.indexOf(entry.el);
	const target = { forward: index + 1, backward: index - 1, front: siblings.length - 1, back: 0 }[direction];
	if (!Number.isInteger(target)) {
		throw new Error('Unknown order.');
	}
	if (target < 0 || target >= siblings.length || target === index) {
		return [];
	}
	const other = siblings[target];
	if (Math.abs(target - index) === 1) {
		const [a, b] = index < target ? [entry.el, other] : [other, entry.el];
		return [{ start: a.s, end: a.e, text: doc.text.slice(b.s, b.e) }, { start: b.s, end: b.e, text: doc.text.slice(a.s, a.e) }];
	}
	const indent = xml.indentOf(doc.text, entry.el) ?? '';
	const text = indent + doc.text.slice(entry.el.s, entry.el.e);
	const remove = xml.removeElement(doc.xml, entry.el);
	const at = target > index ? siblings.length : 0;
	return [...remove, ...xml.insertChild(doc.xml, holder, text, at === siblings.length ? undefined : 0)];
}

function boundsOf(doc, entries) {
	const frames = entries.map(entry => frameOf(entry.el));
	const x = Math.min(...frames.map(f => f.x));
	const y = Math.min(...frames.map(f => f.y));
	return { x, y, width: Math.max(...frames.map(f => f.x + f.width)) - x, height: Math.max(...frames.map(f => f.y + f.height)) - y };
}

/** Wraps sibling views in a new stack view or plain view at the first one's place; their frames become relative to it. */
function embed(doc, ids, kind) {
	if (!Array.isArray(ids) || ids.length === 0 || ids.length > 200) {
		throw new Error('Select the views to embed.');
	}
	if (!['stackView', 'view'].includes(kind)) {
		throw new Error('Unknown container.');
	}
	const entries = ids.map(id => viewEntry(doc, id));
	if (entries.some(slotOf)) throw new Error('A built-in cell view must stay in its content view.');
	const holder = entries[0].el.parent;
	if (holder.name !== 'subviews' || entries.some(entry => entry.el.parent !== holder)) {
		throw new Error('The views must share one parent.');
	}
	const groups = subviewMasks(doc, holder, ids);
	const siblings = xml.elements(holder);
	entries.sort((a, b) => siblings.indexOf(a.el) - siblings.indexOf(b.el));
	const box = boundsOf(doc, entries);
	const used = new Set(doc.ids);
	const spec = make(kind, newId(used), { x: box.x, y: box.y });
	spec.kids.find(kid => kid.name === 'rect').attrs = [['key', 'frame'], ...rectAttrs(box)];
	const indent = xml.indentOf(doc.text, entries[0].el) ?? '';
	const inner = entries.map(entry => {
		const f = frameOf(entry.el);
		const text = doc.text.slice(entry.el.s, entry.el.e);
		const sub = xml.parse(text);
		const edits = [];
		const frameEl = frameOf(sub.root);
		for (const [name, value] of [['x', f.x - box.x], ['y', f.y - box.y]]) {
			const a = frameEl.el.attrs.find(item => item.n === name);
			edits.push({ start: a.vs, end: a.ve, text: ibNumber(value) });
		}
		if (kind === 'stackView') {
			edits.push(...xml.removeAttr(sub, sub.root, 'fixedFrame'));
		}
		return xml.applyEdits(text, edits);
	});
	const dedent = text => text.split('\n').map((line, index) => (index > 0 && line.startsWith(indent) ? line.slice(indent.length) : line)).join('\n');
	const stack = xml.render({ name: spec.name, attrs: spec.attrs, kids: [...spec.kids, { name: 'subviews', kids: inner.map(dedent) }, ...groups.map(variationSpec)] }, indent, xml.eolOf(doc.text));
	const edits = [{ start: entries[0].el.s - indent.length, end: entries[0].el.e, text: stack }, ...detachMasks(doc, groups)];
	for (const entry of entries.slice(1)) {
		edits.push(...xml.removeElement(doc.xml, entry.el));
	}
	return edits;
}

function insertMoved(doc, parent, entry, index, groups) {
	if (memberships(parent.el, 'subviews', new Set([entry.id])).length) {
		throw new Error('The destination already has an Installed mask for this view.');
	}
	const text = doc.text.slice(entry.el.s, entry.el.e);
	const edits = [];
	const fresh = [];
	for (const group of groups) {
		const { variation, mask } = structuralMask(parent.el, 'subviews', entry.id, group.key);
		if (mask) edits.push(...insertSpec(doc, mask, maskItem(group.items[0])));
		else if (variation) edits.push(...insertSpec(doc, variation, maskSpec(group)));
		else fresh.push(variationSpec(group));
	}
	if (!fresh.length) return [...edits, ...insertSubview(doc, parent, text, index)];
	const holder = child(parent.el, 'subviews');
	const indent = (xml.indentOf(doc.text, parent.el) ?? '') + '    ';
	const eol = xml.eolOf(doc.text);
	// A self-closing destination needs one replacement for the subviews and all new variations.
	if (!holder) fresh.unshift({ name: 'subviews', kids: [text] });
	const rendered = fresh.map(spec => xml.render(spec, indent, eol)).join(eol);
	if (!holder) return [...edits, ...before(doc, parent.el, rendered, BEFORE_SUBVIEWS)];
	return [...edits, ...insertSubview(doc, parent, text, index), { start: holder.e, end: holder.e, text: eol + rendered }];
}

/** Moves a view into another view's subviews (at the end), dropping the constraints that tied it to its old place. */
function moveTo(doc, id, parentId, index) {
	const entry = viewEntry(doc, id);
	if (slotOf(entry)) throw new Error('A built-in cell view must stay in its content view.');
	if (entry.el.parent.name !== 'subviews') throw new Error('Only a subview can be moved.');
	const parent = containerOf(doc, parentId);
	if (isInside(parent.el, entry.el)) {
		throw new Error('A view cannot go inside itself.');
	}
	if (entry.scene !== parent.scene) throw new Error('Move views within the same scene.');
	const holder = entry.el.parent;
	if (holder.parent === parent.el) {
		const siblings = xml.elements(holder);
		const from = siblings.indexOf(entry.el);
		const to = Math.min(index ?? siblings.length - 1, siblings.length - 1);
		if (to === from) return [];
		const text = (xml.indentOf(doc.text, entry.el) ?? '') + doc.text.slice(entry.el.s, entry.el.e);
		return [...xml.removeElement(doc.xml, entry.el), ...insertSpec(doc, holder, text, to > from ? to + 1 : to)];
	}
	const groups = subviewMasks(doc, holder, [id]);
	const gone = idsUnder(entry.el);
	if (repeated(parent) && Array.from(gone).some(item => doc.objects.get(item)?.tag === 'containerView')) {
		throw new Error('An embedded scene cannot be repeated inside a reusable cell.');
	}
	const dropped = externalConstraints(doc, entry.el, gone);
	return [
		...removeReferences(doc, dropped, { moving: entry.el }),
		...detachMasks(doc, groups), ...xml.removeElement(doc.xml, entry.el),
		...insertMoved(doc, parent, entry, index, groups),
	];
}

/** Wraps a scene's controller in a navigation controller: a new scene to its left with a root view controller segue. */
function embedInNavigation(doc, controllerId) {
	const entry = need(doc.objects.get(controllerId), 'The object is gone.');
	if (entry.kind !== 'controller' || entry.reference || entry.tag === 'navigationController') {
		throw new Error('Select a view controller.');
	}
	const used = new Set(doc.ids);
	const id = () => newId(used);
	const navId = id();
	const scenesEl = child(doc.root, 'scenes');
	const canvas = entry.scene.canvas;
	const scene = {
		name: 'scene',
		attrs: [['sceneID', id()]],
		kids: [{ name: 'objects', kids: [
			{ name: 'navigationController', attrs: [['id', navId], ['sceneMemberID', 'viewController']], kids: [
				{ name: 'navigationBar', attrs: [['key', 'navigationBar'], ['contentMode', 'scaleToFill'], ['id', id()]], kids: [{ name: 'rect', attrs: [['key', 'frame'], ['x', '0.0'], ['y', '59'], ['width', '393'], ['height', '50']] }, { name: 'autoresizingMask', attrs: [['key', 'autoresizingMask']] }] },
				{ name: 'connections', kids: [{ name: 'segue', attrs: [['destination', controllerId], ['kind', 'relationship'], ['relationship', 'rootViewController'], ['id', id()]] }] },
			] },
			{ name: 'placeholder', attrs: [['placeholderIdentifier', 'IBFirstResponder'], ['id', id()], ['userLabel', 'First Responder'], ['sceneMemberID', 'firstResponder']] },
		] }, { name: 'point', attrs: [['key', 'canvasLocation'], ['x', ibNumber((canvas?.x ?? 0) - 840)], ['y', ibNumber(canvas?.y ?? 0)]] }],
	};
	const indent = xml.indentOf(doc.text, entry.scene.el) ?? '        ';
	const at = xml.elements(scenesEl).indexOf(entry.scene.el);
	const comment = `${indent}<!--Navigation Controller-->\n`;
	const rendered = comment + xml.render(scene, indent, xml.eolOf(doc.text));
	const edits = xml.insertChild(doc.xml, scenesEl, rendered, at);
	// A scene's comment sits between scenes, so the element before the comment is the insertion point of insertChild.
	if (doc.initialViewController === controllerId) {
		edits.push(...xml.setAttr(doc.xml, doc.root, 'initialViewController', navId));
	}
	// What led to the controller now leads to the navigation controller that holds it.
	for (const connection of doc.connections.values()) {
		if (connection.el.name === 'segue' && connection.kind !== 'relationship') {
			for (const el of segueAndTriggers(connection.el)) {
				if (attr(el, 'destination') === controllerId) edits.push(...xml.setAttr(doc.xml, el, 'destination', navId));
			}
		}
	}
	if (!child(entry.el, 'navigationItem')) {
		edits.push(...xml.insertChild(doc.xml, entry.el, { name: 'navigationItem', attrs: [['key', 'navigationItem'], ['id', id()]] }, xml.elements(entry.el).findIndex(kid => kid.name === 'connections') === -1 ? undefined : xml.elements(entry.el).findIndex(kid => kid.name === 'connections')));
	}
	return { edits, id: navId };
}

// Constraints

function owningHolder(entries) {
	if (entries[0] === entries[1]) throw new Error('Select two different views.');
	const chain = entry => {
		const out = [];
		for (let current = entry; current; current = current.parent) {
			out.push(current);
		}
		return out;
	};
	const [first, ...rest] = entries.map(chain);
	const owner = first.find(candidate => candidate.kind === 'view' && rest.every(list => list.includes(candidate)));
	return need(owner, 'The views have no common parent.');
}

function addConstraintsTo(doc, owner, specs) {
	const holder = child(owner.el, 'constraints');
	if (holder) {
		const eol = xml.eolOf(doc.text);
		const indent = (xml.indentOf(doc.text, holder) ?? '') + '    ';
		return insertSpec(doc, holder, specs.map(spec => xml.render(spec, indent, eol)).join(eol));
	}
	const kids = xml.elements(owner.el);
	const index = kids.findIndex(kid => ['variation', 'userDefinedRuntimeAttributes', 'connections'].includes(kid.name));
	return insertSpec(doc, owner.el, { name: 'constraints', kids: specs }, index === -1 ? undefined : index);
}

const superviewOf = view => need(view.parent && view.parent.kind === 'view' ? view.parent : undefined, 'This view has no superview.');

/**
 * Adds constraints. `spec.kind`: pin (view, edge, to: 'superview' | 'safeArea' | id, constant, margin), size (view,
 * attribute, constant), equal (views, attribute), align (views, attribute, constant), center (view, axis), ratio (view,
 * ratio). Returns { edits, id } for the first new constraint.
 */
function addConstraint(doc, spec) {
	const used = new Set(doc.ids);
	const id = newId(used);
	const build = (item, index) => {
		const attrs = [['firstItem', item.first], ['firstAttribute', item.firstAttribute]];
		if (item.second) attrs.push(['secondItem', item.second], ['secondAttribute', item.secondAttribute]);
		if (item.constant) attrs.push(['constant', ibNumber(item.constant)]);
		if (item.multiplier) attrs.push(['multiplier', item.multiplier]);
		attrs.push(['id', index ? newId(used) : id]);
		return { name: 'constraint', attrs };
	};
	const constant = spec.constant === undefined ? 0 : finite(spec.constant, 'The constant');
	const involved = [];
	let owner;
	const items = [];
	switch (spec.kind) {
		case 'pin': {
			const view = viewEntry(doc, spec.view);
			if (!EDGES.includes(spec.edge)) {
				throw new Error('Unknown edge.');
			}
			involved.push(view);
			if (spec.margin && spec.to && spec.to !== 'superview') throw new Error('Only a superview pin can use layout margins.');
			const edge = spec.edge;
			const guide = doc.objects.get(spec.to)?.kind === 'guide';
			if (spec.to === 'superview' || spec.to === 'safeArea' || spec.to === undefined || guide) {
				owner = superviewOf(view);
				let second = owner.id;
				let containerEdge = spec.margin ? `${edge}Margin` : edge;
				if (spec.to === 'safeArea') {
					second = need(owner.children.find(kid => kid.kind === 'guide' && attr(kid.el, 'key') === 'safeArea'), 'This view has no safe area.').id;
				} else if (guide) {
					const target = need(pinGuides(doc, owner).find(g => g.id === spec.to), 'Select a layout guide of the superview.');
					if (target.key === 'keyboard') {
						if (edge !== 'bottom') throw new Error('Pin the bottom of the view above the keyboard.');
						containerEdge = 'top';
					}
					second = target.id;
				}
				// Interface Builder lists the container first for a trailing or bottom pin.
				items.push(['bottom', 'trailing', 'right'].includes(spec.edge) ? { first: second, firstAttribute: containerEdge, second: view.id, secondAttribute: edge, constant } : { first: view.id, firstAttribute: edge, second, secondAttribute: containerEdge, constant });
			} else {
				const other = viewEntry(doc, spec.to);
				involved.push(other);
				owner = owningHolder([view, other]);
				const opposite = { top: 'bottom', bottom: 'top', leading: 'trailing', trailing: 'leading', left: 'right', right: 'left' }[spec.edge];
				items.push(['bottom', 'trailing', 'right'].includes(spec.edge) ? { first: other.id, firstAttribute: opposite, second: view.id, secondAttribute: edge, constant } : { first: view.id, firstAttribute: edge, second: other.id, secondAttribute: opposite, constant });
			}
			break;
		}
		case 'size': {
			const view = viewEntry(doc, spec.view);
			if (!SIZE_ATTRS.includes(spec.attribute)) {
				throw new Error('Unknown size attribute.');
			}
			involved.push(view);
			owner = view;
			items.push({ first: view.id, firstAttribute: spec.attribute, constant });
			break;
		}
		case 'equal':
		case 'align': {
			const names = spec.kind === 'equal' ? SIZE_ATTRS : ALIGN_ATTRS;
			if (!names.includes(spec.attribute) || !Array.isArray(spec.views) || spec.views.length !== 2) {
				throw new Error('Select two views and an attribute.');
			}
			const [a, b] = spec.views.map(id => viewEntry(doc, id));
			involved.push(a, b);
			owner = owningHolder([a, b]);
			items.push({ first: a.id, firstAttribute: spec.attribute, second: b.id, secondAttribute: spec.attribute, constant });
			break;
		}
		case 'center': {
			const view = viewEntry(doc, spec.view);
			involved.push(view);
			owner = superviewOf(view);
			if (spec.axis !== undefined && !['x', 'y', 'both'].includes(spec.axis)) throw new Error('Unknown axis.');
			const axes = spec.axis === 'both' ? ['centerX', 'centerY'] : spec.axis === 'y' ? ['centerY'] : ['centerX'];
			for (const axis of axes) {
				items.push({ first: view.id, firstAttribute: axis, second: owner.id, secondAttribute: axis, constant: axes.length === 1 ? constant : 0 });
			}
			break;
		}
		case 'ratio': {
			const view = viewEntry(doc, spec.view);
			if (typeof spec.ratio !== 'string' || !/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(spec.ratio) || !spec.ratio.split(':').every(n => Number.isFinite(+n) && +n > 0)) {
				throw new Error('The ratio is written like 16:9.');
			}
			involved.push(view);
			owner = view;
			items.push({ first: view.id, firstAttribute: 'width', second: view.id, secondAttribute: 'height', multiplier: spec.ratio });
			break;
		}
		default:
			throw new Error('Unknown constraint.');
	}
	const ambiguous = ambiguousIds(doc);
	if (ambiguous.has(owner.id) || items.some(item => ambiguous.has(item.first) || ambiguous.has(item.second))) {
		throw new Error('The constraint endpoints are ambiguous.');
	}
	const entries = constraintScope(doc, owner, ambiguous);
	if (items.some(item => !entries.has(item.first) || (item.second && !entries.has(item.second)))) {
		throw new Error('Constraints cannot cross prototype or view tree boundaries.');
	}
	const edits = addConstraintsTo(doc, owner, items.map(build));
	for (const view of new Set(involved)) {
		if (view.el.parent.name !== 'subviews') continue;
		edits.push(...xml.removeAttr(doc.xml, view.el, 'fixedFrame'));
		if (attr(view.el, 'translatesAutoresizingMaskIntoConstraints') !== 'NO') {
			edits.push(...xml.setAttr(doc.xml, view.el, 'translatesAutoresizingMaskIntoConstraints', 'NO'));
		}
	}
	return { edits, id };
}

module.exports = { addObject, addTopLevel, topLevelKinds, deleteObject, removeConstraint, duplicate, reorder, embed, embedInNavigation, moveTo, addConstraint, addScene, kindsFor, containerOf, tableModes, changeTableMode, KINDS, VIEW_KINDS, GESTURE_KINDS, SCENE_KINDS, sceneKinds };
