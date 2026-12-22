'use strict';
// Avalonia's .axaml. An element is a control, `<Grid.RowDefinitions>` a property of its parent; panels lay their children
// out, so a control has a place (a cell, a side, an order) more often than a position.
const { XmlForm, FormError, attr, elements, child } = require('./xmlform');
const { need, outermost, round, eolOf } = require('./util');
const catalog = require('./catalog/avalonia');

const SKIP = /^(?:x:|sys:|Design\b|.*(?:Template|Style|Styles|Theme|Resources|Dictionary|Transition|Transitions|Animation|Brush|Binding|Definition|Transform|Effect|Flyout|Geometry|Behavior|Trigger)$|(?:Run|Bold|Italic|Span|LineBreak|InlineUIContainer|Setter|KeyFrame|KeyBinding|Thickness|String)$)/;
const HOLDS = /\.(?:Content|Child|Children|Items|Tabs|Pages|Pane)$/;
const isNumber = value => /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value ?? '');
const bound = value => /^\{(?!\})/.test(value ?? '');
const ROOTS = /^(?:.*Window|UserControl|.*UserControl|.*View|.*Page|Panel|Grid|StackPanel|DockPanel|Border|Canvas|ContentControl)$/;
const local = name => name.split(':').at(-1);

class AvaloniaForm extends XmlForm {
	constructor(text) {
		super(text, 'avalonia', catalog);
		const root = this.xml.root;
		if (!/avaloniaui/.test(attr(root, 'xmlns') ?? '')) throw new FormError('This is not an Avalonia view.');
		if (!ROOTS.test(local(root.name))) throw new FormError(`This file is ${/^[AEIOU]/.test(root.name) ? 'an' : 'a'} ${root.name}, not a window or a control.`);
		const visit = (el, parent) => {
			const node = this.addNode({ name: attr(el, 'x:Name') ?? attr(el, 'Name') ?? '', cls: el.name, src: el }, parent);
			this.holders(node).forEach(holder => elements(holder).forEach(kid => { if (!kid.name.includes('.') && !SKIP.test(kid.name) && kid.name !== this.itemTag(node)) visit(kid, node); }));
		};
		visit(root, undefined);
		this.codeClass = attr(root, 'x:Class');
		this.className = this.codeClass?.split('.').at(-1) ?? root.name;
	}
	holders(node) { return [node.src, ...elements(node.src).filter(el => el.name.startsWith(`${node.cls}.`) && HOLDS.test(el.name))]; }
	itemTag(node) { return this.spec(node)?.item; }
	shortClass(cls) { return local(cls); }
	isVisual(node) { return node === this.root || this.spec(node)?.look !== 'component'; }
	isContainer(node) { const spec = this.spec(node); return node === this.root || (spec ? Boolean(spec.container) && !(spec.text === 'Content' && (attr(node.src, 'Content') !== undefined || this.inner(node))) : node.children.length > 0); }
	fields(node) { return node === this.root ? this.catalog.form.fields : { ...this.catalog.base, ...(this.spec(node)?.fields ?? {}), ...this.attached(node) }; }
	/** The properties that the parent gives: a cell, a side, a position. */
	attached(node) { return ATTACHED[local(node.parent?.cls ?? '')] ?? {}; }
	kind(node) { const cls = local(node.cls); return this.catalog.classes[cls]?.layout ?? (node === this.root ? 'fill' : this.isContainer(node) ? 'stack' : undefined); }

	num(node, ...names) { for (const name of names) { const value = attr(node.src, name); if (isNumber(value)) return Number(value); } return undefined; }
	edges(value) { const parts = (value ?? '').split(/[\s,]+/).filter(Boolean).map(Number); return !parts.length || parts.some(part => !Number.isFinite(part)) ? undefined : parts.length === 1 ? [parts[0], parts[0], parts[0], parts[0]] : parts.length === 2 ? [parts[0], parts[1], parts[0], parts[1]] : parts.length === 4 ? parts : undefined; }
	outer(node) { return this.edges(attr(node.src, 'Margin')); }
	frame(node) {
		if (node === this.root) return { x: 0, y: 0, w: this.num(node, 'd:DesignWidth', 'Width', 'MinWidth') ?? 800, h: this.num(node, 'd:DesignHeight', 'Height', 'MinHeight') ?? 450 };
		const spec = this.spec(node), size = spec?.size ?? [];
		const text = this.get(node, { name: spec?.text ?? 'Content', type: 'str' });
		const scale = (this.num(node, 'FontSize') ?? 14) / 14;
		const lines = String(text ?? '').split('\n'), wide = spec?.text && !['edit', 'spin'].includes(spec.look) && text ? Math.max(...lines.map(line => line.length)) * 7.2 * scale + ({ button: 18, checkbox: 28, radio: 28, switch: 50 }[spec.look] ?? 2) : 0;
		return { x: this.num(node, 'Canvas.Left') ?? 0, y: this.num(node, 'Canvas.Top') ?? 0, w: this.num(node, 'Width', 'MinWidth') ?? (spec?.look === 'label' && text ? wide : Math.max(size[0] ?? 100, wide)), h: this.num(node, 'Height', 'MinHeight') ?? (spec?.look === 'label' ? 18 * scale * lines.length : size[1] ?? 32) };
	}
	autoSize(node) { return { w: this.num(node, 'Width') === undefined, h: this.num(node, 'Height') === undefined }; }
	dockOf(node) { return this.spec(node)?.isPage ? 'Contents' : undefined; }
	clientRect(node) { const { w, h } = super.clientRect(node); return this.spec(node)?.page ? { x: 0, y: 34, w, h: Math.max(0, h - 34) } : { x: 0, y: 0, w, h }; }
	insets(node) { return this.spec(node)?.look === 'group' ? [6, 24, 6, 6] : undefined; }
	/** `Auto,*,2*,100` or the elements as CSS tracks. */
	tracks(node, name) {
		const holder = child(node.src, `${node.cls}.${name}s`);
		const list = attr(node.src, `${name}s`)?.split(/[\s,]+/).filter(Boolean) ?? (holder && elements(holder).filter(el => el.name === name).map(el => attr(el, name === 'RowDefinition' ? 'Height' : 'Width') ?? '*'));
		return list?.length ? list.map(item => /\*$/.test(item) ? `${Number.parseFloat(item) || 1}fr` : isNumber(item) ? `${item}px` : 'auto') : undefined;
	}
	layoutOf(node) {
		const kind = this.kind(node);
		const margin = this.edges(attr(node.src, 'Padding')) ?? [0, 0, 0, 0];
		const down = attr(node.src, 'Orientation') === 'Vertical';
		switch (kind) {
			case 'v': return { type: 'box', dir: attr(node.src, 'Orientation') === 'Horizontal' ? 'h' : 'v', gap: this.num(node, 'Spacing') ?? 0, margin };
			case 'flow': return { type: 'flow', dir: down ? 'v' : 'h', gap: this.num(node, 'LineSpacing') ?? 0, hgap: this.num(node, 'ItemSpacing') ?? 0, margin };
			case 'grid': { const rowSizes = this.tracks(node, 'RowDefinition') ?? ['1fr'], colSizes = this.tracks(node, 'ColumnDefinition') ?? ['1fr']; return { type: 'grid', gap: this.num(node, 'RowSpacing') ?? 0, hgap: this.num(node, 'ColumnSpacing') ?? 0, margin, rowSizes, colSizes, rows: rowSizes.length, cols: colSizes.length }; }
			case 'uniform': { const count = Math.max(1, node.children.length), cols = this.num(node, 'Columns') || (this.num(node, 'Rows') ? Math.ceil(count / this.num(node, 'Rows')) : Math.ceil(Math.sqrt(count))), rows = this.num(node, 'Rows') || Math.ceil(count / cols); return { type: 'grid', gap: 0, hgap: 0, margin, rowSizes: Array(rows).fill('1fr'), colSizes: Array(cols).fill('1fr'), rows, cols, ordered: true }; }
			case 'dock': return { type: 'dock', gap: this.num(node, 'VerticalSpacing') ?? 0, hgap: this.num(node, 'HorizontalSpacing') ?? 0, margin };
			case 'stack': case 'fill': return { type: kind, margin };
			default: return undefined;
		}
	}
	placeOf(node) {
		if (!node.parent) return undefined;
		const align = this.alignOf(node), word = { Left: 'LEFT', Right: 'RIGHT', Center: 'CENTER', Top: 'TOP', Bottom: 'BOTTOM' };
		const at = node.parent.children.indexOf(node.id), parentLayout = this.kind(node.parent) === 'uniform' ? this.layoutOf(node.parent) : undefined;
		const last = this.kids(node.parent).filter(kid => this.isVisual(kid)).at(-1) === node && attr(node.parent.src, 'LastChildFill')?.toLowerCase() !== 'false';
		return {
			row: parentLayout ? Math.floor(at / parentLayout.cols) : this.num(node, 'Grid.Row') ?? 0, col: parentLayout ? at % parentLayout.cols : this.num(node, 'Grid.Column') ?? 0, rs: this.num(node, 'Grid.RowSpan') ?? 1, cs: this.num(node, 'Grid.ColumnSpan') ?? 1,
			dock: last ? 'Fill' : attr(node.src, 'DockPanel.Dock') ?? 'Left', v: word[align.v], h: word[align.h],
		};
	}
	alignOf(node) {
		const h = attr(node.src, 'HorizontalAlignment') ?? this.spec(node)?.across ?? (this.num(node, 'Width') === undefined ? 'Stretch' : 'Center'), v = attr(node.src, 'VerticalAlignment') ?? (this.num(node, 'Height') === undefined ? this.spec(node)?.across ? 'Center' : 'Stretch' : 'Center');
		return { h: h === 'Stretch' && this.num(node, 'Width') !== undefined ? 'Center' : h, v: v === 'Stretch' && this.num(node, 'Height') !== undefined ? 'Center' : v };
	}
	stretch(node) { const { h, v } = this.alignOf(node); return { h: h === 'Stretch', v: v === 'Stretch', growH: false, growV: false }; }
	fontOf(node) {
		const size = this.num(node, 'FontSize'), family = attr(node.src, 'FontFamily'), weight = attr(node.src, 'FontWeight'), style = attr(node.src, 'FontStyle');
		return size || family || weight || style ? { family: bound(family) ? '' : family ?? '', size, bold: /Bold|Black|Heavy/.test(weight ?? ''), italic: /Italic|Oblique/.test(style ?? ''), underline: false } : undefined;
	}

	inner(node) { const { src } = node; return !src.self && !elements(src).length ? this.textOf(src).trim() : ''; }
	get(node, field) {
		const { name, type } = field;
		if (type === 'strings') {
			const tag = this.itemTag(node), items = elements(node.src).filter(el => el.name === tag);
			return items.length && items.every(el => !elements(el).length) ? items.map(el => attr(el, 'Content') ?? this.textOf(el).trim()) : undefined;
		}
		const raw = attr(node.src, name) ?? (name === this.spec(node)?.text && ['Text', 'Content'].includes(name) ? this.inner(node) || undefined : undefined);
		if (raw === undefined) return undefined;
		if (type === 'str' || type === 'text') return raw.replace(/^\{\}/, '');
		if (bound(raw)) return undefined;
		switch (type) {
			case 'bool': return /^true$/i.test(raw) ? true : /^false$/i.test(raw) ? false : undefined;
			case 'int': case 'num': return isNumber(raw) ? Number(raw) : undefined;
			case 'color': return /^#[0-9a-f]{8}$/i.test(raw) ? `#${raw.slice(3).toLowerCase()}` : /^#[0-9a-f]{6}$/i.test(raw) ? raw.toLowerCase() : /^#[0-9a-f]{3}$/i.test(raw) ? `#${[...raw.slice(1)].map(char => char + char).join('').toLowerCase()}` : raw;
			default: return raw;
		}
	}
	set(node, field, value) {
		const { name, type } = field;
		if (type === 'strings') {
			const tag = this.itemTag(node), old = elements(node.src).filter(el => el.name === tag);
			const lines = (value ?? []).map(text => this.render({ name: tag, text }, this.indentOf(node.src) + this.unit)).join(eolOf(this.text));
			if (!old.length) return lines ? this.insert(node.src, lines) : [];
			const start = this.lineOf(old[0]).start;
			return [{ start, end: this.lineOf(old.at(-1)).end, text: lines && lines + eolOf(this.text) }];
		}
		const inner = attr(node.src, name) === undefined && name === this.spec(node)?.text && this.inner(node);
		if (inner) return this.setText(node.src, value ?? '');
		if (value === undefined || value === '' && type === 'str' || this.same(value, field.fallback)) return this.setAttr(node.src, name, undefined);
		return [...(name.startsWith('d:') ? this.design() : []), ...this.setAttr(node.src, name, type === 'bool' ? value ? 'True' : 'False' : String(value))];
	}
	coerce(field, value) {
		const checked = super.coerce(field, value);
		if (checked !== undefined && EDGES.has(field.name) && !this.edges(checked) && !bound(checked)) throw new FormError(`${field.name} takes one, two or four numbers: left, top, right, bottom.`);
		return checked;
	}
	design() {
		const { root } = this.xml, add = (name, value) => attr(root, name) === undefined ? this.setAttr(root, name, value) : [];
		return [...add('xmlns:d', 'http://schemas.microsoft.com/expression/blend/2008'), ...add('xmlns:mc', 'http://schemas.openxmlformats.org/markup-compatibility/2006'), ...add('mc:Ignorable', 'd')];
	}

	setFrame(id, rect) {
		const node = this.node(id), edits = [];
		const put = (name, value) => { if (value !== undefined) edits.push(...this.setAttr(node.src, name, String(round(value)))); };
		if (node === this.root) {
			const name = (axis, design) => attr(node.src, design) !== undefined || attr(node.src, axis) === undefined ? design : axis;
			if (rect.w !== undefined) put(name('Width', 'd:DesignWidth'), rect.w);
			if (rect.h !== undefined) put(name('Height', 'd:DesignHeight'), rect.h);
			return [...(edits.length ? this.design() : []), ...edits];
		}
		if ((rect.x !== undefined || rect.y !== undefined) && this.layoutOf(node.parent)) throw new FormError('The panel places this control. Change its margin or its alignment.');
		put('Canvas.Left', rect.x); put('Canvas.Top', rect.y);
		put('Width', rect.w === undefined ? undefined : Math.max(0, rect.w)); put('Height', rect.h === undefined ? undefined : Math.max(0, rect.h));
		return edits;
	}

	/** The attributes that place a control in `parent`. */
	placing(parent, rect) {
		const kind = this.kind(parent), kids = this.kids(parent).filter(kid => kid.id !== rect.self && this.isVisual(kid));
		if (kind === 'fill' && (kids.length || attr(parent.src, 'Content') !== undefined || this.inner(parent))) throw new FormError('This control holds one other control. Put a panel into it first.');
		if (kind === 'abs') return [['Canvas.Left', String(round(rect.x ?? 10))], ['Canvas.Top', String(round(rect.y ?? 10))]];
		if (kind === 'grid') {
			const { rows, cols } = this.layoutOf(parent);
			const taken = new Set(kids.map(kid => { const at = this.placeOf(kid); return `${at.row}:${at.col}`; }));
			let { row, col } = rect;
			if (row === undefined) [row, col] = [...Array(rows * cols).keys()].map(i => [Math.floor(i / cols), i % cols]).find(([r, c]) => !taken.has(`${r}:${c}`)) ?? [0, 0];
			return [...(row ? [['Grid.Row', String(row)]] : []), ...(col ? [['Grid.Column', String(col)]] : [])];
		}
		if (kind === 'dock' && rect.dock && rect.dock !== 'Fill') return [['DockPanel.Dock', rect.dock]];
		return [];
	}
	into(parent, body, next) {
		const holder = elements(parent.src).find(el => el.name.startsWith(`${parent.cls}.`) && HOLDS.test(el.name)) ?? parent.src;
		// The last child of a DockPanel fills it, so a new one goes before.
		const before = next ?? (this.kind(parent) === 'dock' ? this.kids(parent).filter(kid => this.isVisual(kid)).at(-1) : undefined);
		const indent = this.indentOf(holder) + this.unit;
		return this.insert(holder, body(indent), before?.src.parent === holder ? before.src : undefined);
	}
	add(parentId, cls, rect = {}) {
		const parent = this.node(parentId), spec = need(this.catalog.classes[cls], 'Unknown component.');
		if (Boolean(this.spec(parent)?.page) !== Boolean(spec.isPage)) throw new FormError(spec.isPage ? 'A tab goes into a tab control.' : 'Add the control to a tab.');
		const free = this.kind(parent) === 'abs', name = this.freshName(cls);
		const own = [];
		if (spec.text === 'Content') own.push(['Content', cls]); else if (cls === 'TextBlock') own.push(['Text', 'TextBlock']); else if (spec.text === 'Header') own.push(['Header', spec.isPage ? `Tab ${parent.children.length + 1}` : cls]);
		if (cls === 'ContentControl') own.pop();
		if (spec.look === 'shape') own.push([cls === 'Line' ? 'Stroke' : 'Fill', 'DodgerBlue'], ...(cls === 'Line' ? [['StartPoint', '0,0'], ['EndPoint', '100,100']] : []));
		if (rect.w !== undefined || free && spec.container && spec.text !== 'Content' || ['shape', 'image'].includes(spec.look) && !spec.isPage) own.push(['Width', String(round(rect.w ?? spec.size[0]))], ['Height', String(round(rect.h ?? spec.size[1]))]);
		const kids = cls === 'TabControl' ? [{ name: 'TabItem', attrs: [['Header', 'Tab 1']], kids: [{ name: 'Panel' }] }] : spec.isPage ? [{ name: 'Panel' }] : cls === 'Menu' ? [{ name: 'MenuItem', attrs: [['Header', '_File']] }] : [];
		const next = rect.before && this.nodes.get(rect.before);
		return { name, edits: this.into(parent, indent => this.render({ name: cls, attrs: [['x:Name', name], ...this.placing(parent, rect), ...own], kids }, indent), next?.parent === parent ? next : undefined) };
	}
	dropNode(node) { const holder = node.src.parent; return this.drop(holder?.name.includes('.') && elements(holder).length === 1 ? holder : node.src); }
	remove(ids) { return outermost([...this.closure(ids)].flatMap(node => this.dropNode(node))); }
	move(id, parentId, rect = {}) {
		const node = this.node(id), parent = this.node(parentId);
		if (!this.canRemove(node) || this.isInside(node, parent) || this.spec(node)?.isPage || this.spec(parent)?.page) throw new FormError('The control cannot go there.');
		const next = rect.before && this.nodes.get(rect.before);
		if (next === node) return [];
		const kind = this.kind(parent), same = parent === node.parent;
		if (same && kind === 'abs') return this.setFrame(id, { x: rect.x, y: rect.y });
		if (same && ['fill', 'stack'].includes(kind)) return [];
		const placed = this.placing(parent, { ...rect, self: id });
		if (same && kind === 'grid') return ['Grid.Row', 'Grid.Column'].flatMap(name => this.setAttr(node.src, name, placed.find(([key]) => key === name)?.[1]));
		const lines = this.reindent(node.src, ''), openLength = this.reindent({ ...node.src, e: node.src.oe }, '').length;
		const open = lines.slice(0, openLength).replace(/\s+(?:Canvas|Grid|DockPanel)\.\w+="[^"]*"/g, '').replace(/^<[\w.:]+/, start => start + placed.map(([name, value]) => ` ${name}="${value}"`).join(''));
		const body = indent => (open + lines.slice(openLength)).split('\n').map(line => line.trim() ? indent + line : line).join('\n');
		return [...this.dropNode(node), ...this.into(parent, body, next?.parent === parent ? next : undefined)];
	}
	/** The name, and the bindings `{Binding #name.Text}` that use it. */
	rename(id, name) {
		const node = this.node(id);
		this.checkRename(node, name);
		const edits = this.setAttr(node.src, attr(node.src, 'Name') !== undefined && attr(node.src, 'x:Name') === undefined ? 'Name' : 'x:Name', name);
		if (node.name) for (const found of this.text.matchAll(new RegExp(`(#|ElementName\\s*=\\s*)${node.name}(?!\\w)`, 'g'))) { const start = found.index + found[1].length; edits.push({ start, end: start + node.name.length, text: name }); }
		return edits;
	}

	eventList(node) {
		const known = this.catalog.events(local(node.cls), node === this.root), fields = this.fields(node);
		const extra = node.src.attrs.filter(item => !(item.n in known) && !(item.n in fields) && !/[.:]/.test(item.n) && /^[A-Z]\w*(?:Changed|Changing|Opened|Closed|Pressed|Released|Click|Loaded|Tapped)$/.test(item.n) && /^[A-Za-z_]\w*$/.test(item.v)).map(item => item.n);
		return [...Object.keys(known), ...extra].map(name => ({ name, handler: attr(node.src, name), params: known[name] ?? 'System.EventArgs' }));
	}
	defaultEvent(node) { return this.spec(node)?.event || (node === this.root ? 'Loaded' : this.isVisual(node) ? 'Tapped' : undefined); }
	baseName(cls) { const name = local(cls); return name[0].toLowerCase() + name.slice(1); }
	handlerName(node, event) { const own = node === this.root ? this.className : node.name || this.baseName(node.cls); return `${own[0].toUpperCase()}${own.slice(1)}_On${event}`; }
	setEvent(id, event, handler) { return this.setAttr(this.node(id).src, event, handler); }
	pageTitle(node) { return attr(node.src, 'Header') ?? 'Tab'; }
	activePage(node) { return node.children[this.num(node, 'SelectedIndex') ?? 0]; }
	menuTitles(node) { return this.kids(node).map(kid => attr(kid.src, 'Header') ?? ''); }
	columns(node) { const holder = child(node.src, `${node.cls}.Columns`); return holder ? elements(holder).map(el => attr(el, 'Header') ?? '') : []; }
	others(node) {
		const known = this.fields(node), events = new Set(this.eventList(node).filter(item => item.handler).map(item => item.name));
		return node.src.attrs.filter(item => (!(item.n in known) || this.get(node, known[item.n]) === undefined) && !events.has(item.n) && !/^(?:xmlns|x:Name$|Name$|x:Class$|mc:)/.test(item.n)).map(item => ({ name: item.n, value: item.v.slice(0, 200) }));
	}
}
const EDGES = new Set(['Margin', 'Padding', 'BorderThickness', 'CornerRadius']);
const list = (...items) => Object.fromEntries(items.map(([name, type, more]) => [name, { name, type, ...more }]));
const ATTACHED = {
	Grid: list(['Grid.Row', 'int', { fallback: 0 }], ['Grid.Column', 'int', { fallback: 0 }], ['Grid.RowSpan', 'int', { fallback: 1 }], ['Grid.ColumnSpan', 'int', { fallback: 1 }]),
	DockPanel: list(['DockPanel.Dock', 'enum', { options: ['Left', 'Top', 'Right', 'Bottom'] }]),
	Canvas: list(['Canvas.Left', 'num'], ['Canvas.Top', 'num'], ['Canvas.Right', 'num'], ['Canvas.Bottom', 'num']),
};
module.exports = { AvaloniaForm };
