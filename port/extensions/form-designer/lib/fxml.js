'use strict';
// JavaFX's FXML. Elements with a capital are objects, the others properties; a pane holds its nodes in <children>, or
// directly since `children` is its default property.
const { XmlForm, FormError, attr, elements, child } = require('./xmlform');
const { need, outermost, round, eolOf } = require('./util');
const catalog = require('./catalog/fxml');

const SLOTS = new Set(['children', 'content', 'items', 'tabs', 'panes', 'columns', 'menus', 'buttons', 'top', 'bottom', 'left', 'right', 'center', 'graphic']);
const VALUES = /^(?:Insets|Font|Color|String|Boolean|Double|Integer|FXCollections|ArrayList|ColumnConstraints|RowConstraints|URL|Image|Tooltip|ToggleGroup|KeyCodeCombination|ContextMenu|Scene|Stage|Cursor|LinearGradient|RadialGradient|Stop|DropShadow|InnerShadow|Reflection|Glow|SeparatorMenuItem|CustomMenuItem|PropertyValueFactory|SpinnerValueFactory.*|NumberAxis|CategoryAxis|TreeItem|ListCell|BoxBlur|GaussianBlur|Point3D|Rotate|Scale|Translate)$/;
const isObject = name => /^(?:[a-z][\w]*\.)*[A-Z]/.test(name) && !/\.[a-z]\w*$/.test(name);
const short = name => name.split('.').at(-1);
const isNumber = value => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value ?? '');
const EDGES = ['left', 'top', 'right', 'bottom'];

class FxmlForm extends XmlForm {
	constructor(text) {
		super(text, 'fxml', catalog);
		const visit = (el, parent, slot) => {
			const cls = el.name === 'fx:root' ? attr(el, 'type') ?? 'Pane' : el.name === 'fx:include' ? 'fx:include' : el.name;
			const node = this.addNode({ name: attr(el, 'fx:id') ?? '', cls, src: el, slot }, parent);
			for (const kid of elements(el)) {
				if (kid.name === 'fx:include') visit(kid, node, 'children');
				else if (isObject(kid.name)) { if (!VALUES.test(short(kid.name))) visit(kid, node, this.slotOf(node)); }
				else if (SLOTS.has(kid.name)) for (const inner of elements(kid)) if (inner.name === 'fx:include' || isObject(inner.name) && !VALUES.test(short(inner.name))) visit(inner, node, kid.name);
			}
		};
		visit(this.xml.root, undefined);
		this.codeClass = attr(this.xml.root, 'fx:controller');
		this.className = this.codeClass?.split('.').at(-1) ?? '';
	}
	shortClass(cls) { return short(cls); }
	fullClass(cls) {
		if (cls.includes('.')) return cls;
		const pack = this.catalog.classes[cls]?.pack;
		const imported = [...this.text.matchAll(/<\?import\s+([\w.]+)\s*\?>/g)].map(found => found[1]).find(name => short(name) === cls);
		return imported ?? (pack ? `${pack}.${cls}` : cls);
	}
	spec(node) { return this.catalog.classes[short(node.cls)]; }
	slotOf(node) { return this.spec(node)?.slot ?? 'children'; }
	isVisual(node) { return node === this.root || this.spec(node)?.look !== 'component'; }
	isContainer(node) { const spec = this.spec(node); return spec ? Boolean(spec.container) : node === this.root || node.children.length > 0 && node.cls !== 'fx:include'; }
	fields(node) {
		if (node !== this.root) return { ...this.catalog.base, ...(this.spec(node)?.fields ?? {}) };
		return { 'fx:controller': { name: 'fx:controller', type: 'str' }, ...this.catalog.base, ...(this.spec(node)?.fields ?? {}) };
	}

	num(node, name) { const value = attr(node.src, name); return isNumber(value) && Number(value) >= -1e6 ? Number(value) : undefined; }
	natural(node) {
		const size = this.spec(node)?.size ?? [];
		const pick = (...names) => { for (const name of names) { const value = this.num(node, name); if (value >= 0) return value; } };
		const label = this.spec(node)?.text && !['edit', 'memo'].includes(this.spec(node).look) ? String(attr(node.src, 'text') ?? '').length * 7 + ({ button: 18, checkbox: 24, radio: 24, group: 40 }[this.spec(node).look] ?? 4) : 0;
		return {
			w: pick('prefWidth', 'width', 'fitWidth', 'minWidth') ?? ((this.num(node, 'radius') ?? this.num(node, 'radiusX') ?? 0) * 2 || Math.max(size[0] ?? 100, label)),
			h: pick('prefHeight', 'height', 'fitHeight', 'minHeight') ?? ((this.num(node, 'radius') ?? this.num(node, 'radiusY') ?? 0) * 2 || (size[1] ?? 40)),
		};
	}
	frame(node) {
		const { w, h } = this.natural(node);
		if (node === this.root) return { x: 0, y: 0, w: this.num(node, 'prefWidth') > 0 ? w : 600, h: this.num(node, 'prefHeight') > 0 ? h : 400 };
		return { x: this.num(node, 'layoutX') ?? 0, y: this.num(node, 'layoutY') ?? 0, w, h };
	}
	dockOf(node) { return this.spec(node)?.isPage ? 'Contents' : undefined; }
	clientRect(node) { const { w, h } = super.clientRect(node); return this.spec(node)?.page ? { x: 0, y: 29, w, h: Math.max(0, h - 29) } : { x: 0, y: 0, w, h }; }
	insets(node) { return this.spec(node)?.look === 'group' ? [1, 26, 1, 1] : undefined; }
	anchors(node) { return Object.fromEntries(EDGES.map(edge => [edge, this.num(node, `AnchorPane.${edge}Anchor`)])); }
	place(container) {
		const out = super.place(container);
		if (!/^AnchorPane$/.test(short(container.cls))) return out;
		const room = this.clientRect(container);
		for (const [id, frame] of Object.entries(out)) {
			const { left, top, right, bottom } = this.anchors(this.nodes.get(id));
			if (left !== undefined) { frame.x = left; if (right !== undefined) frame.w = Math.max(0, room.w - left - right); } else if (right !== undefined) frame.x = room.w - right - frame.w;
			if (top !== undefined) { frame.y = top; if (bottom !== undefined) frame.h = Math.max(0, room.h - top - bottom); } else if (bottom !== undefined) frame.y = room.h - bottom - frame.h;
		}
		return out;
	}
	padding(node) {
		const found = child(node.src, 'padding');
		const insets = found && elements(found)[0];
		return insets ? EDGES.map(edge => Number(attr(insets, edge) ?? attr(insets, 'topRightBottomLeft') ?? 0) || 0) : [0, 0, 0, 0];
	}
	layoutOf(node) {
		const spec = this.spec(node);
		const kind = spec?.layout ?? (this.isContainer(node) ? 'abs' : undefined);
		const margin = this.padding(node);
		const gap = this.num(node, 'spacing') ?? this.num(node, 'vgap') ?? 0;
		const align = attr(node.src, 'alignment');
		switch (kind) {
			case 'v': case 'h': return { type: 'box', dir: kind, gap: short(node.cls) === 'ToolBar' ? 5 : gap, margin, align };
			case 'grid': return { type: 'grid', gap, hgap: this.num(node, 'hgap') ?? 0, margin, align, colSizes: this.tracks(node, 'columnConstraints', 'ColumnConstraints', 'prefWidth', 'percentWidth', 'hgrow'), rowSizes: this.tracks(node, 'rowConstraints', 'RowConstraints', 'prefHeight', 'percentHeight', 'vgrow') };
			case 'border': return { type: 'border', margin };
			case 'stack': return { type: 'stack', margin, align };
			case 'flow': return { type: 'flow', gap, hgap: this.num(node, 'hgap') ?? 0, margin, align };
			case 'split': return { type: 'box', dir: attr(node.src, 'orientation') === 'VERTICAL' ? 'v' : 'h', gap: 5, margin, grow: true };
			case 'fill': return { type: 'fill', margin };
			default: return undefined;
		}
	}
	placeOf(node) {
		const num = (name, fallback) => { const value = attr(node.src, name); return value === 'REMAINING' ? 1 : isNumber(value) ? Number(value) : fallback; };
		return { row: num('GridPane.rowIndex', 0), col: num('GridPane.columnIndex', 0), rs: num('GridPane.rowSpan', 1), cs: num('GridPane.columnSpan', 1), slot: node.slot, align: attr(node.src, 'BorderPane.alignment') ?? attr(node.src, 'StackPane.alignment') ?? attr(node.src, 'GridPane.halignment') };
	}
	/** The axes on which a pane takes the size of its content. */
	autoSize(node) { return { w: this.num(node, 'prefWidth') === undefined, h: this.num(node, 'prefHeight') === undefined }; }
	/** The tracks that <columnConstraints> or <rowConstraints> set. */
	tracks(node, box, item, size, percent, grow) {
		const found = child(node.src, box);
		return found && elements(found).filter(el => el.name === item).map(el => {
			const value = name => { const raw = attr(el, name); return isNumber(raw) && Number(raw) > 0 ? Number(raw) : undefined; };
			return value(percent) ? `${value(percent)}fr` : ['ALWAYS', 'SOMETIMES'].includes(attr(el, grow)) ? 'minmax(auto, 1fr)' : value(size) ? `${value(size)}px` : 'auto';
		});
	}
	stretch(node) {
		const panes = ['panel', 'spacer', 'grid', 'listbox', 'tree', 'memo', 'tabs', 'group'].includes(this.spec(node)?.look);
		const grow = name => attr(node.src, name) === 'ALWAYS';
		return { h: panes || grow('HBox.hgrow') || grow('GridPane.hgrow') || /Infinity/.test(attr(node.src, 'maxWidth') ?? '') && !/-Inf/.test(attr(node.src, 'maxWidth')), v: panes || grow('VBox.vgrow') || grow('GridPane.vgrow'), growV: grow('VBox.vgrow') || grow('GridPane.vgrow'), growH: grow('HBox.hgrow') || grow('GridPane.hgrow') };
	}

	get(node, field) {
		const { name, type } = field;
		if (type === 'font') {
			const el = child(node.src, 'font') && elements(child(node.src, 'font'))[0];
			if (!el) return undefined;
			const full = attr(el, 'name') ?? '';
			return { family: full.replace(/(?: (?:Bold|Italic|Regular))+$/, ''), size: Number(attr(el, 'size') ?? 12), bold: / Bold/.test(full), italic: / Italic/.test(full), underline: false };
		}
		if (type === 'strings') {
			const items = child(node.src, 'items');
			const list = items && (elements(items).find(el => el.name === 'FXCollections') ?? items);
			const found = list && elements(list).filter(el => el.name === 'String').map(el => attr(el, 'fx:value') ?? '');
			return found?.length ? found : undefined;
		}
		const raw = attr(node.src, name);
		if (raw === undefined) return undefined;
		if (/^\$\{?/.test(raw) || /^%/.test(raw)) return type === 'str' || type === 'text' ? raw : undefined;
		switch (type) {
			case 'bool': return raw === 'true';
			case 'int': case 'num': return isNumber(raw) && Math.abs(Number(raw)) < 1e12 ? Number(raw) : undefined;
			case 'color': return /^#[0-9a-f]{6}/i.test(raw) ? raw.slice(0, 7).toLowerCase() : raw.toUpperCase();
			default: return raw.replace(/^\\(?=[$%@#\\])/, '');
		}
	}
	/** Imports the classes that new elements name. */
	imports(names) {
		const known = new Set([...this.text.matchAll(/<\?import\s+([\w.*]+)\s*\?>/g)].map(found => found[1]));
		const wanted = [...new Set(names)].filter(name => name.includes('.') && !known.has(name) && !known.has(`${name.slice(0, name.lastIndexOf('.'))}.*`));
		if (!wanted.length) return [];
		const eol = eolOf(this.text);
		const lastImport = [...this.text.matchAll(/<\?import\s+[\w.*]+\s*\?>/g)].at(-1);
		const text = wanted.map(name => `<?import ${name}?>`).join(eol);
		if (lastImport) { const at = lastImport.index + lastImport[0].length; return [{ start: at, end: at, text: eol + text }]; }
		return [{ start: this.xml.root.s, end: this.xml.root.s, text: text + eol + eol }];
	}
	setChild(node, name, spec) {
		const found = child(node.src, name);
		if (!spec) return found ? this.drop(found) : [];
		if (found) return [{ start: found.s, end: found.e, text: this.render(spec, this.indentOf(found)).trimStart() }];
		return this.insert(node.src, spec);
	}
	set(node, field, value) {
		const { name, type } = field;
		if (type === 'font') {
			if (!value) return this.setChild(node, 'font');
			const full = [value.family || 'System', value.bold && 'Bold', value.italic && 'Italic'].filter(Boolean).join(' ');
			return [...this.imports(['javafx.scene.text.Font']), ...this.setChild(node, 'font', { name: 'font', kids: [{ name: 'Font', attrs: [['name', full], ['size', decimal(value.size)]] }] })];
		}
		if (type === 'strings') {
			if (!value?.length) return this.setChild(node, 'items');
			return [...this.imports(['javafx.collections.FXCollections', 'java.lang.String']), ...this.setChild(node, 'items', { name: 'items', kids: [{ name: 'FXCollections', attrs: [['fx:factory', 'observableArrayList']], kids: value.map(item => ({ name: 'String', attrs: [['fx:value', item]] })) }] })];
		}
		if (value === undefined || value === '' && type === 'str' || this.same(value, field.fallback)) return this.setAttr(node.src, name, undefined);
		if (name === 'fx:controller' && !/^[A-Za-z_][\w.$]*$/.test(value)) throw new FormError('The controller is the full name of a Java class.');
		const raw = type === 'num' ? decimal(value) : type === 'str' && name !== 'fx:controller' && /^[$%@\\]/.test(value) && attr(node.src, name) !== value ? value.startsWith('%') || value.startsWith('$') ? value : `\\${value}` : String(value);
		return [...(name.startsWith('fx:') ? this.namespace() : []), ...this.setAttr(node.src, name, raw)];
	}
	namespace() { return attr(this.xml.root, 'xmlns:fx') === undefined ? this.setAttr(this.xml.root, 'xmlns:fx', 'http://javafx.com/fxml/1') : []; }

	setFrame(id, rect) {
		const node = this.node(id);
		const edits = [];
		const put = (name, value) => { if (value !== undefined) edits.push(...this.setAttr(node.src, name, decimal(value))); };
		const shape = this.spec(node)?.fields ?? {};
		const size = (axis, value) => {
			if (value === undefined) return;
			const name = axis === 'w' ? ['width', 'fitWidth'].find(key => key in shape) ?? 'prefWidth' : ['height', 'fitHeight'].find(key => key in shape) ?? 'prefHeight';
			if ('radius' in shape) { if (axis === 'w') put('radius', value / 2); } else if ('radiusX' in shape) put(axis === 'w' ? 'radiusX' : 'radiusY', value / 2);
			else put(name, Math.max(0, value));
		};
		if (node === this.root || this.layoutOf(node.parent)) { size('w', rect.w); size('h', rect.h); return edits; }
		const now = { ...(this.sizes?.get(id) ?? this.frame(node)), ...Object.fromEntries(Object.entries(rect).filter(([, value]) => value !== undefined)) };
		const room = this.sizes?.get(node.parent.id) ?? this.frame(node.parent);
		const { left, top, right, bottom } = short(node.parent.cls) === 'AnchorPane' ? this.anchors(node) : {};
		if (rect.x !== undefined || rect.w !== undefined) {
			if (left !== undefined) put('AnchorPane.leftAnchor', now.x);
			if (right !== undefined) put('AnchorPane.rightAnchor', room.w - now.x - now.w);
			if (rect.x !== undefined && left === undefined) put('layoutX', now.x);
			if (left === undefined || right === undefined) size('w', rect.w);
		}
		if (rect.y !== undefined || rect.h !== undefined) {
			if (top !== undefined) put('AnchorPane.topAnchor', now.y);
			if (bottom !== undefined) put('AnchorPane.bottomAnchor', room.h - now.y - now.h);
			if (rect.y !== undefined && top === undefined) put('layoutY', now.y);
			if (top === undefined || bottom === undefined) size('h', rect.h);
		}
		return edits;
	}

	baseName(cls) { const name = short(cls); return name[0].toLowerCase() + name.slice(1); }
	/** The attributes that put a node into `parent`, and the slot element that holds it. */
	placing(parent, rect) {
		const spec = this.spec(parent), layout = spec?.layout ?? 'abs';
		const kids = this.kids(parent);
		if (layout === 'fill' && kids.length) throw new FormError('This container holds one component. Put a pane into it first.');
		if (layout === 'border') {
			const slot = ['top', 'left', 'center', 'right', 'bottom'].includes(rect.slot) ? rect.slot : ['center', 'top', 'bottom', 'left', 'right'].find(name => !kids.some(kid => kid.slot === name));
			if (!slot || kids.some(kid => kid.slot === slot && kid.id !== rect.self)) throw new FormError(slot ? `The ${slot} of this pane is taken.` : 'Every place of this pane is taken.');
			return { slot, attrs: [] };
		}
		if (layout === 'grid') {
			const taken = new Set(kids.filter(kid => kid.id !== rect.self).map(kid => { const at = this.placeOf(kid); return `${at.row}:${at.col}`; }));
			let { row, col = 0 } = rect;
			if (row === undefined || taken.has(`${row}:${col}`)) { row = kids.length ? Math.max(...kids.map(kid => this.placeOf(kid).row)) + 1 : 0; col = 0; }
			return { slot: 'children', attrs: [...(col ? [['GridPane.columnIndex', String(col)]] : []), ...(row ? [['GridPane.rowIndex', String(row)]] : [])] };
		}
		return { slot: this.slotOf(parent), attrs: layout === 'abs' ? [['layoutX', decimal(rect.x ?? 14)], ['layoutY', decimal(rect.y ?? 14)]] : [] };
	}
	into(parent, slot, body, next) {
		const holder = child(parent.src, slot);
		if (holder) return this.insert(holder, typeof body === 'function' ? body(this.indentOf(holder) + this.unit) : body, next);
		const direct = elements(parent.src).some(el => isObject(el.name) && !VALUES.test(short(el.name)));
		if (direct && slot === this.slotOf(parent)) return this.insert(parent.src, body(this.indentOf(parent.src) + this.unit), next);
		const indent = parent.src.self ? this.indentOf(parent.src) + this.unit : this.indentOf(parent.src) + this.unit;
		const eol = eolOf(this.text);
		return this.insert(parent.src, `${indent}<${slot}>${eol}${body(indent + this.unit)}${eol}${indent}</${slot}>`);
	}
	add(parentId, cls, rect = {}) {
		const parent = this.node(parentId);
		const spec = need(this.catalog.classes[cls], 'Unknown component.');
		if (Boolean(this.spec(parent)?.page) !== Boolean(spec.isPage)) throw new FormError(spec.isPage ? 'A tab goes into a tab pane.' : 'Add the component to a tab.');
		const name = this.freshName(cls);
		const { slot, attrs } = this.placing(parent, rect);
		const own = [];
		if (spec.isPage) own.push(['text', `Tab ${parent.children.length + 1}`]);
		else if (spec.text && !['edit', 'memo'].includes(spec.look)) own.push(['mnemonicParsing', 'mnemonicParsing' in spec.fields ? 'false' : undefined], ['text', cls]);
		if (['memo', 'listbox', 'tree', 'grid', 'panel', 'group', 'tabs', 'chart', 'web', 'slider', 'progress', 'line', 'spacer'].includes(spec.look) && !spec.isPage || rect.w) own.push(['prefWidth', decimal(rect.w ?? spec.size[0])], ['prefHeight', decimal(rect.h ?? spec.size[1])]);
		if ('radius' in spec.fields) own.push(['radius', '50.0']);
		if ('radiusX' in spec.fields) own.push(['radiusX', '100.0'], ['radiusY', '50.0']);
		if ('fill' in spec.fields && spec.look === 'shape') own.push(['fill', 'DODGERBLUE'], ['stroke', 'BLACK']);
		if (cls === 'Rectangle') own.push(['width', '200.0'], ['height', '200.0']);
		if (cls === 'ImageView') own.push(['fitWidth', '200.0'], ['fitHeight', '150.0'], ['preserveRatio', 'true']);
		const all = [['fx:id', name], ...attrs, ...own].filter(([key], index, list) => list.findIndex(([other]) => other === key) === index);
		const next = rect.before && this.nodes.get(rect.before);
		const kids = cls === 'TabPane' ? [{ name: 'tabs', kids: [{ name: 'Tab', attrs: [['text', 'Tab 1']], kids: [{ name: 'content', kids: [{ name: 'AnchorPane' }] }] }] }] : spec.isPage ? [{ name: 'content', kids: [{ name: 'AnchorPane' }] }] : [];
		const packs = [cls, ...(kids.length ? ['Tab', 'AnchorPane'] : [])].map(item => `${this.catalog.classes[item].pack}.${item}`);
		return { name, edits: [...this.namespace(), ...this.imports(packs), ...this.into(parent, slot, indent => this.render({ name: cls, attrs: all, kids }, indent), next?.parent === parent ? next.src : undefined)] };
	}
	/** Removes a node, with the slot element that held only it. */
	dropNode(node, gone = new Set([node])) {
		const holder = node.src.parent;
		const inSlot = holder && !isObject(holder.name) && holder.name !== 'fx:root';
		const alone = inSlot && elements(holder).every(el => [...gone].some(other => other.src === el));
		return this.drop(alone ? holder : node.src);
	}
	remove(ids) { const gone = this.closure(ids); return outermost([...gone].flatMap(node => this.dropNode(node, gone))); }
	move(id, parentId, rect = {}) {
		const node = this.node(id), parent = this.node(parentId);
		if (!this.canRemove(node) || this.isInside(node, parent) || this.spec(node)?.isPage) throw new FormError('The component cannot go there.');
		const next = rect.before && this.nodes.get(rect.before);
		if (next === node) return [];
		if (parent === node.parent && !this.layoutOf(parent)) return this.setFrame(id, { x: rect.x, y: rect.y });
		const { slot, attrs } = this.placing(parent, { ...rect, self: id });
		if (parent === node.parent && slot === node.slot && this.layoutOf(parent)?.type === 'border') return [];
		let open = this.text.slice(node.src.s, node.src.oe).replace(/\s+(?:layoutX|layoutY|(?:AnchorPane|GridPane|BorderPane|HBox|VBox|StackPane)\.\w+)="[^"]*"/g, '');
		open = open.replace(/^<[\w.:]+/, start => start + attrs.map(([name, value]) => ` ${name}="${value}"`).join(''));
		const body = indent => { const lines = this.reindent(node.src, indent); return indent + open + lines.slice(indent.length + node.src.oe - node.src.s + (this.text.slice(node.src.s, node.src.oe).split('\n').length - 1) * (indent.length - this.indentOf(node.src).length)); };
		const same = parent === node.parent;
		return [...(same ? this.drop(node.src) : this.dropNode(node)), ...this.into(parent, slot, body, next?.parent === parent ? next.src : undefined)];
	}
	rename(id, name) {
		const node = this.node(id);
		this.checkRename(node, name);
		return [...this.namespace(), ...this.setAttr(node.src, 'fx:id', name)];
	}

	eventList(node) {
		const known = this.catalog.events(short(node.cls), node === this.root, this.isVisual(node));
		const names = [...new Set([...Object.keys(known), ...node.src.attrs.filter(item => /^on[A-Z]/.test(item.n)).map(item => item.n)])];
		return names.map(name => ({ name, handler: attr(node.src, name)?.replace(/^#/, ''), params: known[name] ?? 'javafx.event.Event' }));
	}
	defaultEvent(node) { return this.spec(node)?.event || undefined; }
	handlerName(node, event) { const own = node.name || this.baseName(node.cls); return `on${own[0].toUpperCase()}${own.slice(1)}${event.replace(/^on/, '')}`; }
	setEvent(id, event, handler) { return this.setAttr(this.node(id).src, event, handler && `#${handler}`); }
	pageTitle(node) { return attr(node.src, 'text') ?? 'Tab'; }
	menu() { return undefined; }
	menuTitles(node) { return this.kids(node).map(kid => attr(kid.src, 'text') ?? ''); }
	columns(node) { return this.kids(node).map(kid => attr(kid.src, 'text') ?? ''); }
	others(node) {
		const known = this.fields(node);
		return node.src.attrs.filter(item => !(item.n in known) && !/^(?:xmlns|on[A-Z]|layout[XY]$)/.test(item.n)).map(item => ({ name: item.n, value: item.v.slice(0, 200) }));
	}
}
const decimal = value => { const rounded = Math.round(value * 100) / 100; return Number.isInteger(rounded) ? `${rounded}.0` : String(rounded); };
module.exports = { FxmlForm, round };
