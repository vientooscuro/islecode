'use strict';
// Qt Designer's .ui (the elements of qtbase's src/tools/uic/ui4.h). A layout is a component of its own, as in Designer's
// object tree: it fills its widget and holds the widgets in <item> elements.
const { XmlForm, FormError, attr, elements, child } = require('./xmlform');
const { need, outermost, round, checkName } = require('./util');
const catalog = require('./catalog/qt');

const TAG = { str: 'string', text: 'string', int: 'number', num: 'double', bool: 'bool', enum: 'enum', set: 'set' };
const LAYOUTS = { QVBoxLayout: 'v', QHBoxLayout: 'h', QGridLayout: 'grid', QFormLayout: 'form' };
const last = value => value.split('::').at(-1);

class QtForm extends XmlForm {
	constructor(text) {
		super(text, 'qt', catalog);
		const ui = this.xml.root;
		if (ui.name !== 'ui') throw new FormError('This is not a Qt Designer form.');
		if (Number.parseFloat(attr(ui, 'version') ?? '4') < 4) throw new FormError('This form is of Qt 3. Convert it with uic3 first.');
		const visit = (el, parent, item) => {
			const cls = el.name === 'spacer' ? 'Spacer' : attr(el, 'class') ?? 'QWidget';
			const node = this.addNode({ name: attr(el, 'name') ?? '', cls, src: el, item }, parent);
			for (const kid of elements(el)) {
				if (kid.name === 'widget' || kid.name === 'layout') visit(kid, node);
				else if (kid.name === 'item' && el.name === 'layout') for (const inner of elements(kid)) if (['widget', 'layout', 'spacer'].includes(inner.name)) visit(inner, node, kid);
			}
		};
		visit(need(child(ui, 'widget'), 'The form has no widget.'), undefined);
		const cls = child(ui, 'class');
		this.className = (cls ? this.textOf(cls) : this.root.name).split('::').at(-1);
		// A promoted widget names the class it extends.
		this.promoted = new Map(elements(child(ui, 'customwidgets') ?? { kids: [] }).map(item => ['class', 'extends'].map(name => child(item, name) && this.textOf(child(item, name)))).filter(([name, base]) => name && base));
	}

	property(node, name, tag = 'property') { return elements(node.src).find(el => el.name === tag && attr(el, 'name') === name); }
	value(node, name, tag) { const found = this.property(node, name, tag); return found && elements(found)[0]; }
	isPage(node) { return Boolean(node.parent && this.spec(node.parent)?.page); }
	isLayout(node) { return node.src.name === 'layout'; }
	layoutNode(node) { return this.kids(node).find(kid => this.isLayout(kid)); }
	canRemove(node) { return node !== this.root && !(node.parent === this.root && this.root.cls === 'QMainWindow' && node.name.toLowerCase() === 'centralwidget'); }
	isVisual(node) { return node === this.root || node.cls !== 'QMenu'; }
	isContainer(node) { return super.isContainer(node) && !['QMenuBar', 'QStatusBar', 'QToolBar'].includes(node.cls); }

	frame(node) {
		const rect = this.value(node, 'geometry');
		const size = this.spec(node)?.size ?? [100, 30];
		const num = name => { const el = rect && child(rect, name); return el ? Number(this.textOf(el)) : undefined; };
		return { x: node === this.root ? 0 : num('x') ?? 0, y: node === this.root ? 0 : num('y') ?? 0, w: num('width') ?? size[0] ?? 400, h: num('height') ?? size[1] ?? 300 };
	}
	dockOf(node) {
		const parent = node.parent;
		if (!parent) return undefined;
		if (this.isLayout(node) || this.spec(parent)?.page || ['QScrollArea', 'QDockWidget'].includes(parent.cls)) return 'Contents';
		if (parent !== this.root || this.root.cls !== 'QMainWindow') return undefined;
		return { QMenuBar: 'MostTop', QToolBar: 'Top', QStatusBar: 'Bottom', QDockWidget: 'Left' }[node.cls] ?? 'Client';
	}
	clientRect(node) {
		const { w, h } = super.clientRect(node);
		const [l, t, r, b] = { QTabWidget: [1, 26, 1, 1], QGroupBox: [1, 18, 1, 1], QDockWidget: [0, 22, 0, 0] }[node.cls] ?? [0, 0, 0, 0];
		return { x: l, y: t, w: Math.max(0, w - l - r), h: Math.max(0, h - t - b) };
	}
	insets(node) { return { QGroupBox: [1, 18, 1, 1], QDockWidget: [0, 22, 0, 0] }[node.cls]; }
	layoutOf(node) {
		const num = (name, fallback) => { const el = this.value(node, name); return el ? Number(this.textOf(el)) : fallback; };
		if (node.cls === 'QSplitter') return { type: 'box', dir: last(this.get(node, this.field(node, 'orientation')) ?? 'Horizontal') === 'Vertical' ? 'v' : 'h', gap: 5, margin: [0, 0, 0, 0], grow: true };
		const kind = LAYOUTS[node.cls];
		if (!kind || !this.isLayout(node)) return undefined;
		const edge = node.parent && !this.isLayout(node.parent) ? 9 : 0;
		const margin = ['leftMargin', 'topMargin', 'rightMargin', 'bottomMargin'].map(name => num(name, num('margin', edge)));
		const gap = num('spacing', 6);
		return kind === 'v' || kind === 'h' ? { type: 'box', dir: kind, gap, margin } : { type: 'grid', gap, margin, form: kind === 'form' };
	}
	placeOf(node) {
		if (!node.item) return undefined;
		const num = (name, fallback) => Number(attr(node.item, name) ?? fallback);
		return { row: num('row', 0), col: num('column', 0), rs: num('rowspan', 1), cs: num('colspan', 1), align: attr(node.item, 'alignment') };
	}
	/** Whether the widget grows with its layout, from its size policy or its class's usual one. */
	stretch(node) {
		if (this.isLayout(node)) return { h: true, v: true, growH: true, growV: true };
		const policy = this.value(node, 'sizePolicy');
		const grows = value => /Expanding|Ignored/.test(value ?? '');
		if (policy) return { h: !/^Fixed|^Maximum/.test(attr(policy, 'hsizetype') ?? ''), growH: grows(attr(policy, 'hsizetype')), v: grows(attr(policy, 'vsizetype')) };
		if (node.cls === 'Spacer') return /Vertical/.test(this.get(node, this.field(node, 'orientation')) ?? '') ? { h: false, v: true } : { h: true, v: false };
		const look = this.spec(node)?.look;
		const wide = ['edit', 'memo', 'listbox', 'tree', 'grid', 'slider', 'progress', 'tabs', 'web', 'image', 'panel', 'group', 'spacer'].includes(look);
		return { h: true, growH: wide, v: ['memo', 'listbox', 'tree', 'grid', 'panel', 'group', 'tabs', 'image', 'spacer', 'web', 'calendar'].includes(look) || !this.spec(node) };
	}

	get(node, field) {
		if (field.type === 'strings') {
			const items = elements(node.src).filter(el => el.name === 'item').map(item => elements(item).find(el => attr(el, 'name') === 'text')).filter(Boolean);
			return items.length ? items.map(el => this.textOf(elements(el)[0])) : undefined;
		}
		const el = this.value(node, field.name) ?? (field.name === 'orientation' ? this.value(node, 'orientation') : undefined);
		if (!el) return undefined;
		if (field.type === 'font') {
			const text = name => child(el, name) && this.textOf(child(el, name));
			return { family: text('family') ?? '', size: text('pointsize') && Number(text('pointsize')), bold: text('bold') === 'true' || /Bold/.test(text('fontweight') ?? ''), italic: text('italic') === 'true', underline: text('underline') === 'true' };
		}
		const raw = this.textOf(el);
		const option = value => field.options.find(item => last(item) === last(value.trim())) ?? value.trim();
		switch (field.type) {
			case 'bool': return raw === 'true';
			case 'int': case 'num': return Number(raw);
			case 'enum': return option(raw);
			case 'set': return raw.split('|').filter(Boolean).map(option).filter(item => field.options.includes(item));
			default: return raw;
		}
	}
	/** Writes a property; a layout, a spacer and a widget keep them before their children. */
	put(node, name, spec, tag = 'property') {
		const found = this.property(node, name, tag);
		if (!spec) return found ? this.drop(found) : [];
		const indent = this.indentOf(node.src) + this.unit;
		const whole = { name: tag, attrs: [['name', name]], kids: [spec] };
		if (found) return [{ start: found.s, end: found.e, text: this.render(whole, this.indentOf(found)).trimStart() }];
		const props = elements(node.src).filter(el => el.name === 'property');
		const after = props.at(-1);
		if (after && name !== 'geometry') return [{ start: after.e, end: after.e, text: `${this.text.includes('\r\n') ? '\r\n' : '\n'}${this.render(whole, indent)}` }];
		return this.insert(node.src, whole, elements(node.src)[0]);
	}
	set(node, field, value) {
		const { name, type } = field;
		if (type === 'strings') {
			const old = elements(node.src).filter(el => el.name === 'item');
			const added = (value ?? []).map(text => this.render({ name: 'item', kids: [{ name: 'property', attrs: [['name', 'text']], kids: [{ name: 'string', text }] }] }, this.indentOf(node.src) + this.unit)).join('\n');
			if (!old.length) return added ? this.insert(node.src, added) : [];
			const start = this.lineOf(old[0]).start;
			return [{ start, end: this.lineOf(old.at(-1)).end, text: added && `${added}\n` }];
		}
		if (value === undefined) return this.put(node, name);
		if (type === 'font') {
			const flag = (key, on) => on ? [{ name: key, text: 'true' }] : [];
			return this.put(node, name, { name: 'font', kids: [...(value.family ? [{ name: 'family', text: value.family }] : []), { name: 'pointsize', text: String(round(value.size)) }, ...flag('bold', value.bold), ...flag('italic', value.italic), ...flag('underline', value.underline)] });
		}
		const old = this.value(node, name);
		if (this.same(value, field.fallback)) return old ? this.put(node, name) : [];
		let text = type === 'set' ? value.join('|') : String(value);
		// Newer files spell the enumeration out, Qt::Orientation::Horizontal; an edit keeps the file's way.
		if (type === 'enum' && old && this.textOf(old).split('::').length > 2) text = [...this.textOf(old).split('::').slice(0, -1), last(value)].join('::');
		if (name === 'buddy') return this.put(node, name, { name: 'cstring', text });
		if (old && old.name === TAG[type]) return this.setText(old, text);
		return this.put(node, name, { name: TAG[type], text });
	}
	fields(node) {
		if (this.isLayout(node) || node.src.name === 'spacer') return this.spec(node)?.fields ?? {};
		return super.fields(node);
	}

	setFrame(id, rect) {
		const node = this.node(id);
		if (node.item || this.isLayout(node)) throw new FormError('The layout places this widget.');
		const old = this.value(node, 'geometry');
		const next = { ...this.frame(node), ...Object.fromEntries(Object.entries(rect).filter(([, value]) => value !== undefined)) };
		const values = { x: next.x, y: next.y, width: Math.max(0, next.w), height: Math.max(0, next.h) };
		if (old && ['x', 'y', 'width', 'height'].every(name => child(old, name))) {
			return Object.entries(values).filter(([name]) => node !== this.root || name === 'width' || name === 'height').flatMap(([name, value]) => this.setText(child(old, name), String(round(value))));
		}
		return this.put(node, 'geometry', this.rect(values));
	}
	rect(values) { return { name: 'rect', kids: Object.entries(values).map(([name, value]) => ({ name, text: String(round(value)) })) }; }

	freshName(cls) {
		const base = cls === 'Spacer' ? 'spacer' : cls === 'QWidget' ? 'widget' : cls.replace(/^Q/, '').replace(/^[A-Z]+(?![a-z])|^[A-Z]/, start => start.toLowerCase()).replace(/^vBoxLayout|^vboxLayout/, 'verticalLayout').replace(/^hBoxLayout|^hboxLayout/, 'horizontalLayout');
		const taken = new Set(this.names());
		if (!taken.has(base)) return base;
		for (let i = 2; ; i++) if (!taken.has(`${base}_${i}`)) return `${base}_${i}`;
	}
	/** Where a component dropped on `node` goes: a main window's central widget, a widget's layout. */
	target(node) {
		let at = node;
		if (at === this.root && at.cls === 'QMainWindow') at = need(this.kids(at).find(kid => !['QMenuBar', 'QToolBar', 'QStatusBar', 'QDockWidget', 'QMenu'].includes(kid.cls)), 'The main window has no central widget.');
		if (at.cls === 'QScrollArea') at = this.kids(at)[0] ?? at;
		return this.layoutNode(at) ?? at;
	}
	itemSpec(layout, place = {}) {
		if (!['QGridLayout', 'QFormLayout'].includes(layout.cls)) return [];
		const taken = new Set(this.kids(layout).map(kid => `${this.placeOf(kid).row}:${this.placeOf(kid).col}`));
		let { row, col } = place;
		if (row === undefined || taken.has(`${row}:${col ?? 0}`)) { row = Math.max(-1, ...this.kids(layout).map(kid => this.placeOf(kid).row)) + 1; col = 0; }
		return [['row', String(row)], ['column', String(col ?? 0)]];
	}
	spec4(cls, name, rect) {
		const spec = this.catalog.classes[cls];
		const kids = [];
		if (spec.spacer) return { name: 'spacer', attrs: [['name', name]], kids: [{ name: 'property', attrs: [['name', 'orientation']], kids: [{ name: 'enum', text: 'Qt::Horizontal' }] }, { name: 'property', attrs: [['name', 'sizeHint'], ['stdset', '0']], kids: [{ name: 'size', kids: [{ name: 'width', text: '40' }, { name: 'height', text: '20' }] }] }] };
		if (rect) kids.push({ name: 'property', attrs: [['name', 'geometry']], kids: [this.rect(rect)] });
		if (spec.text === 'text' && cls !== 'QLineEdit') kids.push({ name: 'property', attrs: [['name', 'text']], kids: [{ name: 'string', text: cls === 'QLabel' ? 'TextLabel' : cls.replace(/^Q/, '') }] });
		if (spec.text === 'title') kids.push({ name: 'property', attrs: [['name', 'title']], kids: [{ name: 'string', text: 'GroupBox' }] });
		if ('orientation' in spec.fields) kids.push({ name: 'property', attrs: [['name', 'orientation']], kids: [{ name: 'enum', text: 'Qt::Horizontal' }] });
		if (cls === 'QTabWidget' || cls === 'QStackedWidget') kids.push(this.pageSpec(cls, name === 'tabWidget' ? 'tab' : `${name}_page`, 'Tab 1'));
		if (cls === 'QScrollArea') kids.push({ name: 'property', attrs: [['name', 'widgetResizable']], kids: [{ name: 'bool', text: 'true' }] }, { name: 'widget', attrs: [['class', 'QWidget'], ['name', `${name}WidgetContents`]] });
		return { name: 'widget', attrs: [['class', cls], ['name', name]], kids };
	}
	pageSpec(cls, name, title) { return { name: 'widget', attrs: [['class', 'QWidget'], ['name', name]], kids: cls === 'QTabWidget' ? [{ name: 'attribute', attrs: [['name', 'title']], kids: [{ name: 'string', text: title }] }] : [] }; }

	add(parentId, cls, rect = {}) {
		const spec = need(this.catalog.classes[cls], 'Unknown component.');
		const parent = this.node(parentId);
		if (this.spec(parent)?.page) {
			if (cls !== 'QWidget') throw new FormError('Add the component to a page.');
			const name = this.freshName(parent.cls === 'QTabWidget' ? 'QTab' : 'QPage');
			return { name, edits: this.insert(parent.src, this.pageSpec(parent.cls, name, `Tab ${parent.children.length + 1}`)) };
		}
		const name = this.freshName(cls);
		if (spec.layout) return this.addLayout(parent, cls, name, rect);
		const at = this.target(parent);
		if (this.isLayout(at) || at.cls === 'QSplitter') {
			const before = rect.before && this.nodes.get(rect.before);
			const next = before?.parent === at ? before.item ?? before.src : undefined;
			const widget = this.spec4(cls, name);
			return { name, edits: this.insert(at.src, at.cls === 'QSplitter' ? widget : { name: 'item', attrs: this.itemSpec(at, rect), kids: [widget] }, next) };
		}
		if (spec.spacer) throw new FormError('A spacer goes into a layout.');
		const kids = elements(at.src).filter(el => el.name === 'widget' || el.name === 'layout');
		const tail = elements(at.src).find(el => el.name === 'addaction' || kids.length && el.s > kids.at(-1).s && el.name !== 'widget');
		return { name, edits: this.insert(at.src, this.spec4(cls, name, { x: rect.x ?? 10, y: rect.y ?? 10, width: rect.w ?? spec.size[0], height: rect.h ?? spec.size[1] }), tail) };
	}
	/** A layout on a widget takes the widgets that are there, in the order they stand. */
	addLayout(parent, cls, name, place) {
		let at = parent;
		if (at === this.root && at.cls === 'QMainWindow') at = need(this.kids(at).find(kid => this.dockOf(kid) === 'Client'), 'The main window has no central widget.');
		if (at.cls === 'QScrollArea') at = this.kids(at)[0] ?? at;
		const inside = this.isLayout(at) ? at : this.layoutNode(at);
		if (inside) return { name, edits: this.insert(inside.src, { name: 'item', attrs: this.itemSpec(inside, place), kids: [{ name: 'layout', attrs: [['class', cls], ['name', name]] }] }) };
		if (!this.isContainer(at)) throw new FormError('This widget holds no layout.');
		const byRow = cls !== 'QHBoxLayout';
		const kids = this.kids(at).filter(kid => this.isVisual(kid)).sort((a, b) => { const [p, q] = [this.frame(a), this.frame(b)]; return byRow ? p.y - q.y || p.x - q.x : p.x - q.x || p.y - q.y; });
		const inner = this.indentOf(at.src) + this.unit;
		let row = -1, lastY = -Infinity, col = 0;
		const items = kids.map(kid => {
			const { y } = this.frame(kid);
			if (y - lastY > 10) { row++; col = 0; lastY = y; } else col++;
			const geometry = this.property(kid, 'geometry');
			const lines = this.reindent(kid.src, inner + this.unit + this.unit);
			const without = geometry ? lines.replace(/^[ \t]*<property name="geometry">[\s\S]*?<\/property>\r?\n?/m, '') : lines;
			const cell = LAYOUTS[cls] === 'grid' || LAYOUTS[cls] === 'form' ? ` row="${row}" column="${LAYOUTS[cls] === 'form' ? Math.min(col, 1) : col}"` : '';
			return `${inner}${this.unit}<item${cell}>\n${without}\n${inner}${this.unit}</item>`;
		});
		const layout = items.length ? `${inner}<layout class="${cls}" name="${name}">\n${items.join('\n')}\n${inner}</layout>` : this.render({ name: 'layout', attrs: [['class', cls], ['name', name]] }, inner);
		const edits = kids.flatMap(kid => this.drop(kid.src));
		if (!kids.length) return { name, edits: this.insert(at.src, layout) };
		return { name, edits: [{ ...edits.shift(), text: '' }, ...edits].map((edit, index, list) => index === list.length - 1 ? edit : edit).concat(this.insertAfterProps(at.src, layout, kids)) };
	}
	insertAfterProps(el, body, gone) {
		const first = [...gone].sort((a, b) => a.src.s - b.src.s)[0].src;
		const start = this.lineOf(first).start;
		return [{ start, end: start, text: `${body}\n` }];
	}

	references(names) {
		const found = [];
		const visit = el => {
			for (const kid of elements(el)) {
				if (kid.name === 'connection' && ['sender', 'receiver'].some(name => child(kid, name) && names.has(this.textOf(child(kid, name)))) || kid.name === 'tabstop' && names.has(this.textOf(kid)) || kid.name === 'addaction' && names.has(attr(kid, 'name'))) found.push(kid);
				else if (kid.name === 'property' && attr(kid, 'name') === 'buddy' && names.has(this.textOf(elements(kid)[0] ?? kid))) found.push(kid);
				else visit(kid);
			}
		};
		visit(this.xml.root);
		return found;
	}
	remove(ids) {
		const gone = this.closure(ids);
		return outermost([...[...gone].flatMap(node => this.drop(node.item ?? node.src)), ...this.references(new Set([...gone].map(node => node.name).filter(Boolean))).flatMap(el => this.drop(el))]);
	}
	move(id, parentId, rect = {}) {
		const node = this.node(id);
		const at = this.target(this.node(parentId));
		if (!this.canRemove(node) || this.isInside(node, at) || this.isPage(node)) throw new FormError('The widget cannot go there.');
		const next = rect.before && this.nodes.get(rect.before);
		if (next === node) return [];
		if (this.isLayout(at)) {
			const attrs = this.itemSpec(at, rect).map(([name, value]) => ` ${name}="${value}"`).join('');
			const inner = this.indentOf(at.src) + this.unit;
			const body = this.reindent(node.src, inner + this.unit).replace(/^[ \t]*<property name="geometry">[\s\S]*?<\/property>\r?\n/m, '');
			return [...this.drop(node.item ?? node.src), ...this.insert(at.src, `${inner}<item${attrs}>\n${body}\n${inner}</item>`, next?.parent === at ? next.item : undefined)];
		}
		if (node.cls === 'Spacer') throw new FormError('A spacer goes into a layout.');
		const inner = this.indentOf(at.src) + this.unit;
		if (at === node.parent) return this.setFrame(id, { x: rect.x, y: rect.y });
		const size = this.sizes?.get(id) ?? this.frame(node);
		const geometry = `${inner}${this.unit}${this.render({ name: 'property', attrs: [['name', 'geometry']], kids: [this.rect({ x: rect.x ?? 10, y: rect.y ?? 10, width: size.w, height: size.h })] }, inner + this.unit).trimStart()}`;
		let body = this.reindent(node.src, inner).replace(/^[ \t]*<property name="geometry">[\s\S]*?<\/property>\r?\n/m, '');
		body = node.src.self ? body.replace(/\/>$/, `>\n${geometry}\n${inner}</${node.src.name}>`) : body.replace(/^([^>]*>)/, `$1\n${geometry}`);
		return [...this.drop(node.item ?? node.src), ...this.insert(at.src, body)];
	}

	rename(id, name) {
		const node = this.node(id);
		this.checkRename(node, name);
		const edits = this.setAttr(node.src, 'name', name);
		const old = new Set([node.name]);
		for (const el of this.references(old)) {
			if (el.name === 'addaction') edits.push(...this.setAttr(el, 'name', name));
			else if (el.name === 'connection') { for (const part of ['sender', 'receiver']) if (child(el, part) && this.textOf(child(el, part)) === node.name) edits.push(...this.setText(child(el, part), name)); }
			else edits.push(...this.setText(el.name === 'property' ? elements(el)[0] : el, name));
		}
		if (node === this.root) { const cls = child(this.xml.root, 'class'); if (cls && this.textOf(cls) === node.name) edits.push(...this.setText(cls, name)); }
		return edits;
	}

	eventList(node) { const known = this.catalog.events(node.cls, node === this.root, this.isVisual(node)); return Object.entries(known).map(([name, params]) => ({ name, params, auto: `on_${node.name}_${name}` })); }
	defaultEvent(node) { return this.spec(node)?.event || undefined; }
	handlerName(node, event) { return `on_${node.name}_${event}`; }
	/** The slot connects by its name, so the form file has nothing to say. */
	setEvent(id, event, handler) {
		if (handler !== undefined && handler !== this.handlerName(this.node(id), event)) throw new FormError('Qt connects this slot by its name, so the name is fixed.');
		return [];
	}
	pageTitle(node) { const el = this.value(node, 'title', 'attribute'); return el ? this.textOf(el) : node.name; }
	setPageTitle(node, title) { return this.put(node, 'title', { name: 'string', text: title }, 'attribute'); }
	activePage(node) { const el = this.value(node, 'currentIndex'); return this.kids(node)[el ? Number(this.textOf(el)) : 0]?.id; }
	menu() {
		const bar = this.kids(this.root).find(node => node.cls === 'QMenuBar');
		return bar && this.kids(bar).map(node => this.get(node, this.field(node, 'title')) ?? node.name);
	}
	others(node) {
		const known = this.fields(node);
		return elements(node.src).filter(el => el.name === 'property' && attr(el, 'name') !== 'geometry' && !(attr(el, 'name') in known)).map(el => ({ name: attr(el, 'name'), value: this.textOf(el).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) }));
	}
}
module.exports = { QtForm, checkName };
