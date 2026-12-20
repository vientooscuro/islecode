'use strict';
// UIKit's static rows belong to sections, while reusable rows belong directly to the prototypes
// collection. The mode and the collection must change in the same WorkspaceEdit.
const xml = require('./xml');
const { idFactory, insertSpec } = require('./scenes');
const { listConfiguration } = require('./cell-fields');
const { attr, child, childrenNamed, elements } = xml;

function tableRoot(doc, table) {
	const owner = table?.parent;
	return doc.supported && doc.kind === 'storyboard' && !doc.launchScreen && table?.tag === 'tableView' &&
		owner?.tag === 'tableViewController' && owner.id && owner.scene && attr(table.el, 'key') === 'view' &&
		table.el.parent === owner.el && !doc.duplicates?.includes(table.id) && !doc.duplicates?.includes(owner.id);
}

// UIKit owns the refresh control on the table view controller, outside the table's rows.
function refreshState(doc, controller) {
	if (!doc.supported || doc.platform !== 'ios' || doc.launchScreen || controller?.tag !== 'tableViewController') return;
	if (doc.kind === 'storyboard' ? controller.scene?.controller !== controller : controller.el.parent.name !== 'objects') return;
	const unique = item => item?.id && doc.objects.get(item.id) === item && !doc.duplicates?.includes(item.id) &&
		!doc.constraints.has(item.id) && !doc.connections.has(item.id) && !item.el.attrs.some(a => ['ref', 'reference', 'source', 'destination', 'target'].includes(a.n));
	if (!unique(controller) || attr(controller.el, 'refreshControl') !== undefined) return;
	const kids = elements(controller.el);
	const tables = kids.filter(el => attr(el, 'key') === 'view');
	const table = controller.children.find(item => item.el === tables[0]);
	if (tables.length !== 1 || table?.tag !== 'tableView' || !unique(table)) return;
	const items = kids.filter(el => el.name === 'refreshControl' || attr(el, 'key') === 'refreshControl');
	if (!items.length) return { table };
	const control = controller.children.find(item => item.el === items[0]);
	if (items.length !== 1 || control?.tag !== 'refreshControl' || !unique(control) || attr(control.el, 'key') !== 'refreshControl') return;
	return { table, control };
}

function validList(el, name, item) {
	const lists = childrenNamed(el, name);
	return !lists.length || (lists.length === 1 && elements(lists[0]).every(kid => kid.name === item));
}

function prototypeType(doc, entry) {
	if (entry.tag === 'tableView') return 'tableViewCell';
	return doc.platform === 'tvos' && child(entry.el, 'collectionViewFullScreenLayout') ? 'collectionViewFullScreenCell' : 'collectionViewCell';
}

function prototypeHost(doc, entry) {
	if (doc.kind !== 'storyboard' || doc.launchScreen || (attr(entry.el, 'dataMode') ?? 'prototypes') !== 'prototypes') return false;
	if (child(entry.el, 'sections')) return false;
	if (entry.tag === 'tableView') return !child(entry.el, 'cells') && validList(entry.el, 'prototypes', 'tableViewCell');
	return entry.tag === 'collectionView' && !child(entry.el, 'prototypes') && validList(entry.el, 'cells', prototypeType(doc, entry));
}

function staticHost(doc, entry) {
	const table = entry.tag === 'tableViewSection' ? entry.parent : entry;
	if (!tableRoot(doc, table) || attr(table.el, 'dataMode') !== 'static' || child(table.el, 'prototypes') ||
		child(table.el, 'cells') || !validList(table.el, 'sections', 'tableViewSection')) return false;
	return entry === table || (entry.el.parent === child(table.el, 'sections') && validList(entry.el, 'cells', 'tableViewCell'));
}

function canReorderTableItem(doc, entry) {
	if (entry?.tag === 'tableViewSection') return staticHost(doc, entry);
	if (entry?.tag !== 'tableViewCell') return false;
	const name = entry.el.parent.name;
	if (name === 'prototypes' && entry.parent?.tag === 'tableView') return prototypeHost(doc, entry.parent);
	return name === 'cells' && entry.parent?.tag === 'tableViewSection' && staticHost(doc, entry.parent);
}

// Keep comments and processing instructions in their original order. The only nodes removed by
// conversion must be plain collection wrappers and unreferenced sections without user metadata.
function readRows(doc, table, current) {
	const fromStatic = current === 'static';
	const holder = child(table.el, fromStatic ? 'sections' : 'prototypes');
	const sections = new Set();
	const names = new Set();
	const rows = [];
	const unsupported = 'The table contains unsupported section or row metadata.';
	if (!(fromStatic ? staticHost(doc, table) : prototypeHost(doc, table))) return { reason: unsupported };
	const stack = holder ? [holder] : [];
	while (stack.length) {
		const node = stack.pop();
		if (node.t === 't') {
			if (doc.text.slice(node.s, node.e).trim()) return { reason: unsupported };
			continue;
		}
		if (node.t !== 'e') {
			rows.push(node);
			continue;
		}
		const id = attr(node, 'id');
		if (node.name === 'tableViewCell') {
			if (!id || doc.duplicates?.includes(id)) return { reason: unsupported };
			if (fromStatic && listConfiguration(node) !== undefined) {
				return { reason: 'Switch each configured cell to a legacy style such as Subtitle before switching to prototypes.' };
			}
			if (fromStatic && elements(node).some(kid => attr(kid, 'key') === 'reuseIdentifier')) return { reason: unsupported };
			const identifier = attr(node, 'reuseIdentifier');
			if (fromStatic && identifier?.trim() && names.has(identifier)) return { reason: 'Give each row a unique reuse identifier before switching to prototypes.' };
			names.add(identifier);
			rows.push(node);
			continue;
		}
		if (node.name === 'tableViewSection') {
			if (!id || doc.duplicates?.includes(id) || childrenNamed(node, 'cells').length > 1 || elements(node).some(kid => kid.name !== 'cells')) return { reason: unsupported };
			if (node.attrs.some(a => a.n !== 'id')) return { reason: 'Remove section titles, labels and other section properties before switching to prototypes.' };
			if (!validList(node, 'cells', 'tableViewCell')) return { reason: unsupported };
			sections.add(id);
		} else if (node.attrs.length) return { reason: unsupported };
		for (let i = node.kids.length - 1; i >= 0; i--) stack.push(node.kids[i]);
	}
	if (fromStatic && sections.size) {
		const row = entry => {
			for (let current = entry; current; current = current.parent) {
				if (current.tag === 'tableViewCell' && sections.has(current.parent?.id)) return current;
			}
		};
		const crosses = (id, owner) => {
			const target = row(doc.objects.get(id));
			return sections.has(id) || (target && target !== row(owner));
		};
		for (const link of doc.connections.values()) {
			if (crosses(link.destination, link.owner)) return { reason: 'Disconnect external outlets to static rows and sections before switching to prototypes.' };
		}
		for (const constraint of doc.constraints.values()) {
			if (crosses(constraint.first, constraint.owner) || crosses(constraint.second, constraint.owner)) return { reason: 'Remove constraints from outside a row before switching to prototypes.' };
		}
	}
	return { holder, rows, names, sections };
}

function tableModes(doc, id) {
	const table = doc.objects.get(id);
	if (!tableRoot(doc, table)) return;
	const current = attr(table.el, 'dataMode') ?? 'prototypes';
	const modes = ['prototypes', 'static'];
	if (!modes.includes(current)) return;
	const { reason } = readRows(doc, table, current);
	return reason ? { current, modes: [current], reason } : { current, modes };
}

// Only indentation between elements may move. Text, CDATA, metadata and embedded strings stay byte-for-byte intact.
function renderRow(doc, node, indent, identifier) {
	const original = xml.indentOf(doc.text, node);
	const edits = identifier ? xml.setAttr(doc.xml, node, 'reuseIdentifier', identifier) : [];
	const stack = node.t === 'e' && original !== undefined ? [node] : [];
	while (stack.length) {
		const element = stack.pop();
		if (attr(element, 'xml:space') === 'preserve') continue;
		const children = elements(element);
		if (!children.length) continue;
		for (const kid of element.kids) {
			if (kid.t !== 't') continue;
			const text = doc.text.slice(kid.s, kid.e);
			const pos = text.lastIndexOf('\n');
			if (pos === -1 || text.trim() || !text.startsWith(original, pos + 1)) continue;
			const start = kid.s + pos + 1;
			edits.push({ start, end: start + original.length, text: indent });
		}
		for (const kid of children) stack.push(kid);
	}
	const source = doc.text.slice(node.s, node.e);
	return indent + xml.applyEdits(source, edits.map(edit => ({ start: edit.start - node.s, end: edit.end - node.s, text: edit.text })));
}

function changeTableMode(doc, id, mode) {
	const table = doc.objects.get(id);
	if (!tableRoot(doc, table) || !['prototypes', 'static'].includes(mode)) throw new Error('Select the root table of a table view controller.');
	const current = attr(table.el, 'dataMode') ?? 'prototypes';
	if (current === mode) return { edits: [], id };
	if (!['prototypes', 'static'].includes(current)) throw new Error('Unknown table content mode.');
	const { holder, rows, names, sections, reason } = readRows(doc, table, current);
	if (reason) throw new Error(reason);
	// Future IB versions can reference a section outside the indexed connections. Check once on
	// conversion, never on ordinary inspector reads.
	if (sections.size) {
		const stack = [doc.root];
		while (stack.length) {
			const node = stack.pop();
			if (node.attrs.some(a => a.n !== 'id' && sections.has(a.v))) throw new Error('A section is still referenced in this document.');
			for (const kid of elements(node)) stack.push(kid);
		}
	}
	const edits = xml.setAttr(doc.xml, table.el, 'dataMode', mode);
	const toStatic = mode === 'static';
	const sectionId = toStatic ? idFactory(doc)() : undefined;
	const spec = toStatic ? { name: 'sections', kids: [{ name: 'tableViewSection', attrs: [['id', sectionId]] }] } : { name: 'prototypes' };
	if (!holder) {
		const index = elements(table.el).findIndex(el => ['connections', 'userDefinedRuntimeAttributes', 'variation'].includes(el.name));
		edits.push(...insertSpec(doc, table.el, spec, index === -1 ? undefined : index));
		return { edits, id };
	}
	const indent = xml.indentOf(doc.text, holder) ?? '';
	const eol = xml.eolOf(doc.text);
	const inside = indent + (toStatic ? '            ' : '    ');
	let n = 1;
	const content = rows.map(row => {
		let identifier;
		if (!toStatic && row.t === 'e' && !attr(row, 'reuseIdentifier')?.trim()) {
			do {
				identifier = n === 1 ? 'Cell' : 'Cell' + n;
				n++;
			} while (names.has(identifier));
		}
		return renderRow(doc, row, inside, identifier);
	});
	let text = xml.render(spec, indent, eol).slice(indent.length);
	if (content.length) {
		const lines = toStatic ? ['<sections>', `${indent}    <tableViewSection id="${sectionId}">`, indent + '        <cells>',
			...content, indent + '        </cells>', indent + '    </tableViewSection>', indent + '</sections>'] :
			['<prototypes>', ...content, indent + '</prototypes>'];
		text = lines.join(eol);
	}
	edits.push({ start: holder.s, end: holder.e, text });
	return { edits, id };
}

module.exports = { refreshState, prototypeType, tableModes, changeTableMode, prototypeHost, staticHost, canReorderTableItem };
