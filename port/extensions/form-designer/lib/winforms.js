'use strict';
// Windows Forms keeps a form as the C# statements of InitializeComponent, which Visual Studio runs to build the design.
// Here they are read, never run: one statement is one assignment, call or event, and an edit replaces, adds or removes
// whole statements in the file's own style (`this.` and full names, or the shorter one of .NET 6 and later).
const { Form } = require('./form');
const { FormError, need, mask, closing, lineStart, lineEnd, indentAt, renameIn, outermost, eolOf, round } = require('./util');
const { classBody, methodBody } = require('./code/clike');
const catalog = require('./catalog/winforms');

const W = 'System.Windows.Forms.';
const last = value => value.split('.').at(-1);
const strip = value => value.replace(/^\s*(?:global::)?/, '').trim();

/** Splits at the commas of the top level, by the masked text. */
function split(text, masked, from, to) {
	const parts = [];
	let depth = 0, at = from;
	for (let i = from; i < to; i++) {
		if ('([{<'.includes(masked[i])) depth++;
		else if (')]}>'.includes(masked[i])) depth--;
		else if (masked[i] === ',' && depth === 0) { parts.push([at, i]); at = i + 1; }
	}
	if (masked.slice(at, to).trim() || text.slice(at, to).trim()) parts.push([at, to]);
	return parts.map(([s, e]) => { while (s < e && /\s/.test(text[s])) s++; while (e > s && /\s/.test(text[e - 1])) e--; return { s, e, text: text.slice(s, e) }; });
}

const ESCAPE = { n: '\n', r: '\r', t: '\t', 0: '\0', '\\': '\\', '"': '"', "'": "'", a: '\x07', b: '\b', f: '\f', v: '\v' };
/** The value of a string literal or of literals joined by `+`; undefined for anything else. */
function stringOf(text) {
	let out = '', rest = text.trim();
	while (rest) {
		const verbatim = /^@"((?:[^"]|"")*)"/.exec(rest), plain = /^"((?:[^"\\\r\n]|\\.)*)"/.exec(rest);
		if (verbatim) out += verbatim[1].replaceAll('""', '"');
		else if (plain) out += plain[1].replace(/\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{1,4})|(.))/g, (all, u, x, char) => u || x ? String.fromCharCode(parseInt(u ?? x, 16)) : ESCAPE[char] ?? char);
		else return undefined;
		rest = rest.slice((verbatim ?? plain)[0].length).trim();
		if (!rest) return out;
		if (rest[0] !== '+') return undefined;
		rest = rest.slice(1).trim();
	}
	return undefined;
}
const literal = value => `"${value.replace(/[\\"\n\r\t\0]/g, char => ({ '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\0': '\\0' })[char])}"`;

class WinForm extends Form {
	constructor(text) {
		super(text, 'winforms', catalog);
		this.masked = mask(text);
		const method = methodBody(this.masked, 'InitializeComponent');
		if (!method || method.close === -1) throw new FormError('This file has no InitializeComponent method, so it is no Windows Forms design.');
		this.method = method;
		const owner = [...this.masked.slice(0, method.at).matchAll(/\b(?:class|struct)\s+(\w+)/g)].at(-1);
		this.className = need(owner, 'The class of the form was not found.')[1];
		this.body = classBody(this.masked, this.className);
		this.statements = this.read();
		this.build();
	}

	read() {
		const { masked, text, method } = this;
		const found = [];
		let s = method.open + 1, depth = 0;
		for (let i = s; i < method.close; i++) {
			if ('([{'.includes(masked[i])) depth++;
			else if (')]}'.includes(masked[i])) depth--;
			else if (masked[i] === ';' && depth === 0) {
				while (s < i && /\s/.test(masked[s])) s++;
				found.push({ s, e: i + 1, ...this.statement(s, i) });
				s = i + 1;
			}
		}
		if (masked.slice(s, method.close).trim()) throw new FormError('InitializeComponent has code that a designer does not write. Open the file as text.');
		return found.map(item => ({ ...item, text: text.slice(item.s, item.e) }));
	}
	statement(s, e) {
		const masked = this.masked.slice(s, e), text = this.text;
		const sign = /^([\w.\s\[\]]+?)\s*(\+?=)(?!=)/.exec(masked);
		if (sign) {
			const path = sign[1].replace(/\s+/g, ' ').trim();
			const local = /^[\w.]+(?:<.*>)? (\w+)$/.exec(path);
			let vs = s + sign[0].length;
			while (vs < e && /\s/.test(text[vs])) vs++;
			return { kind: sign[2] === '=' ? 'set' : 'event', path: (local ? local[1] : path).replace(/^this\./, ''), local: Boolean(local), vs, ve: e, value: text.slice(vs, e).trim() };
		}
		const call = /^((?:\(\((?:[\w.:]+)\)\(([\w.]+)\)\)\.)|)([\w.]+)\s*\(/.exec(masked);
		if (call) {
			const open = s + call[0].length - 1;
			const path = (call[2] ? `${call[2]}.` : '') + call[3];
			return { kind: 'call', path: path.replace(/^this\./, ''), args: split(text, this.masked, open + 1, closing(this.masked, open)) };
		}
		return { kind: 'other', path: '' };
	}

	build() {
		const made = new Map();
		// `ClientSize = new Size(...)` sets a property; a component has a field of its own.
		const outside = this.masked.slice(this.body.open, this.method.at) + this.masked.slice(this.method.close, this.body.close);
		const declared = new Set([...outside.matchAll(/\b(\w+)\s*(?:=[^;]*)?;/g)].map(found => found[1]));
		for (const item of this.statements) {
			if (item.kind !== 'set' || item.path.includes('.')) continue;
			const created = /^new\s+(?:global::)?([\w.]+)(?:<[^>]*>)?\s*\(/.exec(item.value);
			if (created && item.path !== 'components' && !item.local && declared.has(item.path)) made.set(item.path, { cls: created[1], make: item });
		}
		const nested = new Map();
		this.owners = new Map();
		const parentOf = new Map(), cell = new Map(), order = new Map();
		const adopt = (parent, arg, more) => {
			const name = strip(arg.text).replace(/^this\./, '');
			if (!made.has(name) || parentOf.has(name)) return;
			parentOf.set(name, parent);
			order.set(name, order.size);
			if (more) cell.set(name, more);
		};
		for (const item of this.statements) {
			if (item.kind !== 'call') continue;
			const found = /^(?:(.*)\.)?(Controls|TabPages|Items|DropDownItems|Columns|Panel1\.Controls|Panel2\.Controls)\.(Add|AddRange|SetChildIndex)$/.exec(item.path);
			if (!found || found[3] === 'SetChildIndex') continue;
			let owner = found[1] ?? '';
			const panel = /^(.*)\.(Panel[12])$/.exec(owner);
			if (panel) { nested.set(owner, panel[1]); }
			if (owner && !panel && !made.has(owner)) continue;
			const list = found[3] === 'AddRange' ? this.elements(item.args[0]) : [item.args[0]];
			if (!list.length || !list[0]) continue;
			const numbers = item.args.slice(1).map(arg => Number(arg.text)).filter(Number.isFinite);
			for (const arg of list) adopt(owner, arg, numbers.length === 2 ? { col: numbers[0], row: numbers[1] } : undefined);
		}
		const isForm = { cls: 'Form' };
		const root = this.addNode({ name: '', cls: isForm.cls, src: {} });
		root.id = '$form';
		this.nodes.clear();
		this.nodes.set(root.id, root);
		const children = new Map();
		for (const name of made.keys()) { const parent = parentOf.get(name) ?? null; if (!children.has(parent)) children.set(parent, []); children.get(parent).push(name); }
		const visit = (owner, node) => {
			const names = [...(children.get(owner) ?? [])].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
			for (const name of names) {
				const kid = this.addNode({ name, cls: made.get(name).cls, src: made.get(name), cell: cell.get(name) }, node);
				if (last(kid.cls) === 'SplitContainer') for (const part of ['Panel1', 'Panel2']) visit(`${name}.${part}`, this.addNode({ name: `${name}.${part}`, cls: 'SplitterPanel', src: {}, fixed: true }, kid));
				visit(name, kid);
			}
		};
		visit('', root);
		// Components without a parent: timers, dialogs, and controls that no container was given.
		visit(null, root);
	}
	elements(arg) {
		if (!arg) return [];
		const open = this.masked.indexOf('{', arg.s) !== -1 && this.masked.indexOf('{', arg.s) < arg.e ? this.masked.indexOf('{', arg.s) : this.masked[arg.s] === '[' ? arg.s : -1;
		return open === -1 ? [arg] : split(this.text, this.masked, open + 1, closing(this.masked, open));
	}

	shortClass(cls) { return last(cls); }
	names() { return [...this.nodes.values()].filter(node => !node.fixed).map(node => node.name).filter(Boolean); }
	path(node, name) { return node === this.root ? name : `${node.name}.${name}`; }
	find(node, name, kind = 'set') { return this.statements.findLast(item => item.kind === kind && item.path === this.path(node, name)); }
	canRemove(node) { return node !== this.root && !node.fixed; }
	isVisual(node) {
		if (node === this.root || node.fixed) return true;
		const spec = this.spec(node);
		return spec ? spec.look !== 'component' : Boolean(this.find(node, 'Size') || this.find(node, 'Location') || node.parent !== this.root && !['MenuStrip', 'ToolStrip', 'StatusStrip', 'DataGridView'].includes(last(node.parent.cls)));
	}
	numbers(node, name) { const found = this.find(node, name); const args = found && /\(([^()]*)\)\s*$/.exec(found.value); const list = args?.[1].split(',').map(part => Number(part.trim().replace(/[FfDd]$/, ''))); return list?.every(Number.isFinite) ? list : undefined; }

	frame(node) {
		const size = this.spec(node)?.size ?? [];
		if (node === this.root) { const [w, h] = this.numbers(node, 'ClientSize') ?? this.numbers(node, 'Size') ?? [284, 261]; return { x: 0, y: 0, w, h }; }
		const [x, y] = this.numbers(node, 'Location') ?? [0, 0];
		const [w, h] = this.numbers(node, 'Size') ?? [size[0] ?? 100, size[1] ?? 40];
		return { x, y, w, h };
	}
	dockOf(node) {
		if (node.fixed) return undefined;
		if (this.spec(node)?.isPage) return 'Contents';
		const dock = this.find(node, 'Dock');
		const side = dock ? last(dock.value) : this.spec(node)?.strip;
		return side && side !== 'None' ? side : undefined;
	}
	clientRect(node) {
		const { w, h } = super.clientRect(node);
		const [l, t, r, b] = { TabControl: [4, 24, 4, 4], GroupBox: [3, 19, 3, 3] }[last(node.cls)] ?? [0, 0, 0, 0];
		const pad = this.numbers(node, 'Padding');
		const [pl, pt, pr, pb] = !pad || last(node.cls) === 'GroupBox' ? [0, 0, 0, 0] : pad.length === 1 ? [pad[0], pad[0], pad[0], pad[0]] : pad;
		return { x: l + pl, y: t + pt, w: Math.max(0, w - l - r - pl - pr), h: Math.max(0, h - t - b - pt - pb) };
	}
	place(container) {
		if (last(container.cls) !== 'SplitContainer') return super.place(container);
		const { w, h } = this.clientRect(container);
		const across = this.find(container, 'Orientation')?.value.endsWith('.Horizontal');
		const at = Math.min(Number(this.find(container, 'SplitterDistance')?.value ?? 50) || 50, across ? h : w), bar = Number(this.find(container, 'SplitterWidth')?.value ?? 4) || 4;
		const [one, two] = container.children;
		return across ? { [one]: { x: 0, y: 0, w, h: at }, [two]: { x: 0, y: at + bar, w, h: Math.max(0, h - at - bar) } } : { [one]: { x: 0, y: 0, w: at, h }, [two]: { x: at + bar, y: 0, w: Math.max(0, w - at - bar), h } };
	}
	layoutOf(node) {
		const kind = this.spec(node)?.layout;
		const pad = this.numbers(node, 'Padding') ?? [0];
		const margin = pad.length === 4 ? pad : [pad[0], pad[0], pad[0], pad[0]];
		if (kind === 'flow') { const down = /\.(?:TopDown|BottomUp)$/.test(this.find(node, 'FlowDirection')?.value ?? ''); return { type: 'flow', dir: down ? 'v' : 'h', gap: 6, hgap: 6, margin: margin.map(value => value + 3) }; }
		if (kind !== 'table') return undefined;
		const styles = (axis, word) => this.statements.filter(item => item.kind === 'call' && item.path === this.path(node, `${axis}Styles.Add`)).map(item => {
			const found = new RegExp(`${word}Style\\s*\\(([^()]*)\\)`).exec(item.args[0]?.text ?? '');
			const [type, size] = (found?.[1] ?? '').split(',').map(part => part.trim());
			return /Percent/.test(type) ? `${parseFloat(size) || 1}fr` : /Absolute/.test(type) ? `${parseFloat(size) || 20}px` : 'auto';
		});
		const count = name => Number(this.find(node, name)?.value) || undefined;
		return { type: 'grid', gap: 6, hgap: 6, margin: margin.map(value => value + 3), rows: count('RowCount'), cols: count('ColumnCount'), rowSizes: styles('Row', 'Row'), colSizes: styles('Column', 'Column') };
	}
	placeOf(node) {
		if (!node.cell) return undefined;
		const span = name => { const call = this.statements.find(item => item.kind === 'call' && item.path === this.path(node.parent, name) && strip(item.args[0]?.text ?? '').replace(/^this\./, '') === node.name); return call ? Number(call.args[1]?.text) || 1 : 1; };
		return { row: node.cell.row, col: node.cell.col, rs: span('SetRowSpan'), cs: span('SetColumnSpan') };
	}
	stretch(node) { const dock = this.dockOf(node), anchor = this.get(node, this.catalog.base.Anchor) ?? []; return { h: ['Fill', 'Top', 'Bottom'].includes(dock) || anchor.includes('Left') && anchor.includes('Right'), v: ['Fill', 'Left', 'Right'].includes(dock) || anchor.includes('Top') && anchor.includes('Bottom') }; }

	get(node, field) {
		const { name, type } = field;
		if (type === 'strings') {
			const calls = this.statements.filter(item => item.kind === 'call' && (item.path === this.path(node, `${name}.AddRange`) || item.path === this.path(node, `${name}.Add`)));
			const items = calls.flatMap(call => call.path.endsWith('AddRange') ? this.elements(call.args[0]) : call.args.slice(0, 1)).map(arg => stringOf(arg.text));
			return items.length && items.every(item => item !== undefined) ? items : undefined;
		}
		const found = this.find(node, name);
		if (!found) return undefined;
		const raw = found.value;
		switch (type) {
			case 'bool': return raw === 'true' ? true : raw === 'false' ? false : undefined;
			case 'int': return /^-?\d+$/.test(raw) ? Number(raw) : undefined;
			case 'num': { const plain = /^-?[\d.]+(?=[FfDdMm]?$)/.exec(raw); if (plain) return Number(plain[0]); const bits = /\{\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*0\s*,\s*(-?\d+)\s*\}/.exec(raw); return bits ? (Number(bits[3]) < 0 ? -1 : 1) * ((bits[1] >>> 0) + (bits[2] >>> 0) * 2 ** 32) / 10 ** (Number(bits[3]) >> 16 & 255) : undefined; }
			case 'enum': return last(raw);
			case 'set': return [...raw.matchAll(/\.(\w+)(?=\s*(?:\||\)|$))/g)].map(item => item[1]).filter(item => field.options.includes(item));
			case 'color': {
				const rgb = /FromArgb\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/.exec(raw);
				if (rgb) { const parts = [...rgb[1].matchAll(/\b(\d+)\b(?!\s*\))|\(\s*(\d+)\s*\)/g)].map(item => Number(item[1] ?? item[2])).slice(-3); return parts.length === 3 ? `#${parts.map(part => part.toString(16).padStart(2, '0')).join('')}` : undefined; }
				const named = /(SystemColors|Color)\.(\w+)$/.exec(raw);
				return named ? `${named[1]}.${named[2]}` : undefined;
			}
			case 'font': {
				const args = /Font\s*\(\s*("(?:[^"\\]|\\.)*")\s*,\s*([\d.]+)[FfDd]?\s*(?:,([\s\S]*))?\)$/.exec(raw);
				if (!args) return undefined;
				const style = args[3] ?? '';
				return { family: stringOf(args[1]), size: Number(args[2]), bold: /\.Bold\b/.test(style), italic: /\.Italic\b/.test(style), underline: /\.Underline\b/.test(style) };
			}
			case 'ref': return strip(raw).replace(/^this\./, '');
			default: return stringOf(raw) ?? (/^resources\./.test(strip(raw)) ? `{${raw}}` : undefined);
		}
	}
	coerce(field, value) { return field.type === 'ref' ? value === undefined || value === null || value === '' ? undefined : need(this.nodes.has(value) && value, 'There is no such component.') : super.coerce(field, value); }

	/** The file's own way to write: `this.` before members, full names of types. */
	get style() {
		if (!this.styles) {
			const lines = this.text.slice(this.method.open, this.method.close);
			const long = /\bnew System\.(?:Windows\.Forms|Drawing)\.|= System\./.test(lines), brief = /\bnew (?:Button|Label|Size|Point|Font|SizeF)\b/.test(lines);
			this.styles = { self: /\bthis\.\w/.test(lines) || !/^\s*\w+(?:\.\w+)? = /m.test(lines) ? 'this.' : '', full: long || !brief };
		}
		return this.styles;
	}
	type(name) { return this.style.full ? name : last(name); }
	member(node, name) { return this.style.self + this.path(node, name); }
	get indent() { const first = this.statements[0]; return first ? indentAt(this.text, first.s) : `${indentAt(this.text, this.method.at)}    `; }
	line(text) { return `${this.indent}${text}${eolOf(this.text)}`; }
	drop(item) { return { start: lineStart(this.text, item.s), end: lineEnd(this.text, item.e), text: '' }; }

	/** The statements that set up one component stand together, by the alphabet. */
	own(node) { return this.statements.filter(item => item.kind !== 'other' && (node === this.root ? item.kind === 'set' && !item.path.includes('.') && !this.nodes.has(item.path) && !item.local && item.path !== 'components' : item.path.startsWith(`${node.name}.`) && !/\.(?:SuspendLayout|ResumeLayout|PerformLayout|BeginInit|EndInit)$/.test(item.path) && item.path.slice(node.name.length + 1).split('.')[0] !== 'Panel1' && item.path.slice(node.name.length + 1).split('.')[0] !== 'Panel2')); }
	assign(node, name, value) {
		const found = this.find(node, name);
		if (value === undefined) return found ? [this.drop(found)] : [];
		if (found) return found.value === value ? [] : [{ start: found.vs, end: found.ve, text: value }];
		return [this.after(node, name, `${this.member(node, name)} = ${value};`)];
	}
	after(node, name, code) {
		const own = this.own(node);
		const before = own.findLast(item => (item.kind === 'set' ? last(item.path) : '') !== '' && last(item.path) < name) ?? undefined;
		const next = own.find(item => item.kind === 'set');
		if (before) { const at = lineEnd(this.text, before.e); return { start: at, end: at, text: this.line(code) }; }
		const start = next ? lineStart(this.text, next.s) : this.blockEnd();
		return { start, end: start, text: this.line(code) };
	}
	/** Where new blocks go: before the form's own, which starts with a comment of its name. */
	blockEnd() {
		const comment = new RegExp(`^[ \\t]*//[ \\t]*\\r?\\n[ \\t]*// ${this.className}[ \\t]*\\r?\\n[ \\t]*//[ \\t]*\\r?\\n`, 'm').exec(this.text.slice(this.method.open, this.method.close));
		if (comment) return this.method.open + comment.index;
		const own = this.own(this.root)[0] ?? this.statements.find(item => item.path === 'ResumeLayout');
		return own ? lineStart(this.text, own.s) : lineStart(this.text, this.method.close);
	}

	set(node, field, value) {
		const { name, type } = field;
		if (type === 'strings') {
			const calls = this.statements.filter(item => item.kind === 'call' && (item.path === this.path(node, `${name}.AddRange`) || item.path === this.path(node, `${name}.Add`)));
			const code = value?.length ? `${this.member(node, `${name}.AddRange`)}(new object[] { ${value.map(literal).join(', ')} });` : undefined;
			if (calls.length) return calls.map((call, index) => index === 0 && code ? { start: call.s, end: call.e, text: code } : this.drop(call));
			return code ? [this.after(node, name, code)] : [];
		}
		if (value === undefined || this.same(value, field.fallback)) return this.assign(node, name, undefined);
		const of = field.of && this.type(field.of);
		const raw = {
			bool: () => String(value), int: () => String(value), enum: () => `${of}.${value}`, ref: () => this.style.self + value,
			num: () => field.decimal ? `new ${this.style.full ? 'decimal' : 'decimal'}(new int[] { ${this.decimal(value).join(', ')} })` : `${value}D`,
			set: () => value.length ? value.map(item => `${of}.${item}`).join(' | ') : `${of}.None`,
			color: () => value.startsWith('#') ? `${this.type('System.Drawing.Color')}.FromArgb(${[1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16)).join(', ')})` : `${this.style.full ? 'System.Drawing.' : ''}${value}`,
			font: () => {
				const style = [value.bold && 'Bold', value.italic && 'Italic', value.underline && 'Underline'].filter(Boolean).map(item => `${this.type('System.Drawing.FontStyle')}.${item}`).join(' | ');
				return `new ${this.type('System.Drawing.Font')}(${literal(value.family)}, ${value.size}F${style ? `, ${style}` : ''})`;
			},
		}[type]?.() ?? literal(value);
		return this.assign(node, name, raw);
	}
	/** `decimal.GetBits`: the number without its point, and the point's place in the last part. */
	decimal(value) {
		const [whole, part = ''] = Math.abs(value).toFixed(4).replace(/\.?0+$/, '').split('.');
		const bits = BigInt(whole + part);
		return [Number(BigInt.asIntN(32, bits)), Number(BigInt.asIntN(32, bits >> 32n)), 0, (part.length << 16) | (value < 0 ? -2147483648 : 0)];
	}

	setFrame(id, rect) {
		const node = this.node(id);
		if (node.fixed) {
			const name = 'SplitterDistance', across = this.find(node.parent, 'Orientation')?.value.endsWith('.Horizontal');
			const value = node.name.endsWith('Panel1') ? across ? rect.h : rect.w : undefined;
			return value === undefined ? [] : this.assign(node.parent, name, String(round(value)));
		}
		const now = this.frame(node), pair = (type, a, b) => `new ${this.type(`System.Drawing.${type}`)}(${round(a)}, ${round(b)})`;
		const edits = [];
		if (node !== this.root && (rect.x !== undefined || rect.y !== undefined)) edits.push(...this.assign(node, 'Location', pair('Point', rect.x ?? now.x, rect.y ?? now.y)));
		if (rect.w !== undefined || rect.h !== undefined) edits.push(...this.assign(node, node === this.root && !(this.find(node, 'Size') && !this.find(node, 'ClientSize')) ? 'ClientSize' : 'Size', pair('Size', Math.max(0, rect.w ?? now.w), Math.max(0, rect.h ?? now.h))));
		return edits;
	}

	baseName(cls) { const name = last(cls); return name[0].toLowerCase() + name.slice(1); }
	collection(parent) { return last(parent.cls) === 'TabControl' ? 'Controls' : 'Controls'; }
	/** `this.panel1.Controls.Add(this.button1);` with the cell of a table. */
	adopt(parent, name, rect) {
		let cell = '';
		if (this.spec(parent)?.layout === 'table') {
			const layout = this.layoutOf(parent), rows = layout.rows ?? 1, cols = layout.cols ?? 1;
			const taken = new Set(this.kids(parent).filter(kid => kid.id !== name).map(kid => `${kid.cell?.row}:${kid.cell?.col}`));
			let { row, col = 0 } = rect;
			if (row === undefined || taken.has(`${row}:${col}`)) [row, col] = need([...Array(rows * cols).keys()].map(i => [Math.floor(i / cols), i % cols]).find(([r, c]) => !taken.has(`${r}:${c}`)), 'Every cell of the table is taken. Add a row first.');
			cell = `, ${col}, ${row}`;
		}
		return `${this.style.self}${parent === this.root ? '' : `${parent.name}.`}${this.collection(parent)}.Add(${this.style.self}${name}${cell});`;
	}
	/** Where the calls that fill a container go: the first is in front, as Visual Studio orders a new control. */
	adoptAt(parent, code, before) {
		const calls = this.statements.filter(item => item.kind === 'call' && item.path === (parent === this.root ? 'Controls.Add' : `${parent.name}.Controls.Add`));
		const next = before && calls.find(call => strip(call.args[0].text).replace(/^this\./, '') === before.name);
		const flow = Boolean(this.layoutOf(parent)) || this.spec(parent)?.page;
		const first = next ?? (flow ? undefined : calls[0]);
		if (first) { const at = lineStart(this.text, first.s); return { start: at, end: at, text: this.line(code) }; }
		if (calls.length) { const at = lineEnd(this.text, calls.at(-1).e); return { start: at, end: at, text: this.line(code) }; }
		const owner = parent.fixed ? parent.parent : parent;
		const own = this.own(owner).filter(item => item.kind === 'set');
		const spot = own.findLast(item => last(item.path) < 'Controls');
		const at = spot ? lineEnd(this.text, spot.e) : own[0] ? lineStart(this.text, own[0].s) : this.blockEnd();
		return { start: at, end: at, text: this.line(code) };
	}
	fieldAt() {
		const fields = [...this.masked.slice(this.method.close, this.body.close).matchAll(/^[ \t]*(?:private|protected|public|internal)\s+[\w.:<>,\s]+?\s+\w+\s*;/gm)];
		if (fields.length) { const found = fields.at(-1); const at = lineEnd(this.text, this.method.close + found.index + found[0].length - 1); return { at, indent: indentAt(this.text, this.method.close + found.index + /^\s*/.exec(found[0])[0].length) }; }
		return { at: lineStart(this.text, this.body.close), indent: indentAt(this.text, this.method.at) };
	}

	add(parentId, cls, rect = {}) {
		const parent = this.node(parentId);
		const spec = need(this.catalog.classes[cls], 'Unknown component.');
		const visual = spec.look !== 'component';
		if (visual && Boolean(this.spec(parent)?.page) !== Boolean(spec.isPage)) throw new FormError(spec.isPage ? 'A page goes into a tab control.' : 'Add the component to a page.');
		if (visual && last(parent.cls) === 'SplitContainer') throw new FormError('Add the component to one of the panels.');
		const name = this.freshName(cls), eol = eolOf(this.text), self = this.style.self, full = this.style.full || cls === 'Timer' ? W + cls : cls; // System.Threading has a Timer too.
		const edits = [];
		const components = this.statements.find(item => item.path === 'components');
		const makers = this.statements.filter(item => item.kind === 'set' && (this.nodes.has(item.path) || item.path === 'components' || item.local) && /^new\b/.test(item.value));
		const args = spec.components ? `${self}components` : '';
		const made = `${self}${name} = new ${full}(${args});`;
		const top = makers.at(-1) ? lineEnd(this.text, makers.at(-1).e) : this.statements[0] ? lineStart(this.text, this.statements[0].s) : lineStart(this.text, this.method.close);
		edits.push({ start: top, end: top, text: (spec.components && !components ? this.line(`${self}components = new System.ComponentModel.Container();`) : '') + this.line(made) });
		const place = (key, value) => `${self}${name}.${key} = ${value};`;
		const lines = [];
		if (visual) {
			if ('AutoSize' in this.catalog.base && ['Label', 'CheckBox', 'RadioButton', 'LinkLabel'].includes(cls)) lines.push(place('AutoSize', 'true'));
			if (!spec.strip || rect.x !== undefined) lines.push(place('Location', `new ${this.type('System.Drawing.Point')}(${spec.isPage ? '4, 24' : `${round(rect.x ?? 12)}, ${round(rect.y ?? 12)}`})`));
			lines.push(place('Name', literal(name)));
			lines.push(place('Size', `new ${this.type('System.Drawing.Size')}(${round(rect.w ?? spec.size[0])}, ${round(rect.h ?? spec.size[1])})`));
			lines.push(place('TabIndex', String(this.kids(parent).filter(kid => this.isVisual(kid)).length)));
			if (cls === 'TableLayoutPanel') lines.unshift(`${self}${name}.ColumnCount = 2;`, ...[0, 1].map(() => `${self}${name}.ColumnStyles.Add(new ${this.type(`${W}ColumnStyle`)}(${this.type(`${W}SizeType`)}.Percent, 50F));`), `${self}${name}.RowCount = 2;`, ...[0, 1].map(() => `${self}${name}.RowStyles.Add(new ${this.type(`${W}RowStyle`)}(${this.type(`${W}SizeType`)}.Percent, 50F));`));
			if (spec.text === 'Text' && !['edit', 'memo', 'combo'].includes(spec.look)) lines.push(place('Text', literal(name)));
			if ('UseVisualStyleBackColor' in spec.fields) lines.push(place('UseVisualStyleBackColor', 'true'));
		}
		const block = this.blockEnd();
		if (lines.length) edits.push({ start: block, end: block, text: [`${this.indent}// `, `${this.indent}// ${name}`, `${this.indent}// `, ...lines.map(line => this.indent + line), ''].join(eol) });
		if (visual) edits.push(this.adoptAt(parent, this.adopt(parent, name, rect), rect.before && this.nodes.get(rect.before)));
		const field = this.fieldAt();
		edits.push({ start: field.at, end: field.at, text: `${field.indent}private ${full} ${name};${eol}` });
		return { name, edits };
	}

	/** Every trace of the components: statements, their comment, the field, and the places that name them. */
	remove(ids) {
		const gone = this.closure(ids);
		const names = new Set([...gone].filter(node => !node.fixed).map(node => node.name));
		const named = arg => names.has(strip(arg.text).replace(/^this\./, ''));
		const edits = [];
		for (const item of this.statements) {
			const owner = item.path.split('.')[0];
			if (names.has(owner)) { edits.push(this.drop(item)); continue; }
			if (item.kind === 'call' && item.path.endsWith('.AddRange') || item.kind === 'call' && item.path === 'Controls.AddRange') {
				const list = this.elements(item.args[0]), rest = list.filter(arg => !named(arg));
				if (rest.length === list.length) continue;
				edits.push(rest.length ? { start: list[0].s, end: list.at(-1).e, text: rest.map(arg => arg.text).join(', ') } : this.drop(item));
			} else if (item.kind === 'call' ? item.args.some(named) : item.kind === 'set' && names.has(strip(item.value).replace(/^this\./, ''))) edits.push(this.drop(item));
		}
		const comments = /^[ \t]*\/\/[ \t]*\r?\n[ \t]*\/\/ (\w+)[ \t]*\r?\n[ \t]*\/\/[ \t]*(?:\r?\n|$)/gm;
		for (const found of this.text.slice(this.method.open, this.method.close).matchAll(comments)) if (names.has(found[1])) edits.push({ start: this.method.open + found.index, end: this.method.open + found.index + found[0].length, text: '' });
		for (const [start, end] of [[this.body.open + 1, this.method.at], [this.method.close, this.body.close]]) {
			for (const found of this.masked.slice(start, end).matchAll(/^[ \t]*(?:private|protected|public|internal)\s+[\w.:<>,\s?]+?\s+(\w+)\s*;[^\n]*(?:\n|$)/gm)) if (names.has(found[1])) edits.push({ start: start + found.index, end: start + found.index + found[0].length, text: '' });
		}
		return outermost(edits);
	}
	move(id, parentId, rect = {}) {
		const node = this.node(id), parent = this.node(parentId);
		if (!this.canRemove(node) || this.isInside(node, parent) || this.spec(node)?.isPage || this.spec(parent)?.page || last(parent.cls) === 'SplitContainer') throw new FormError('The component cannot go there.');
		const next = rect.before && this.nodes.get(rect.before);
		if (next === node) return [];
		if (parent === node.parent && !this.layoutOf(parent)) return this.setFrame(id, { x: rect.x, y: rect.y });
		const old = this.statements.find(item => item.kind === 'call' && /(?:^|\.)Controls\.Add$/.test(item.path) && strip(item.args[0]?.text ?? '').replace(/^this\./, '') === node.name);
		if (!old) throw new FormError('This component is added with others. Move it in the code.');
		return [this.drop(old), this.adoptAt(parent, this.adopt(parent, node.name, rect), next), ...(rect.x === undefined || this.layoutOf(parent) ? [] : this.setFrame(id, { x: rect.x, y: rect.y }))];
	}
	rename(id, name) {
		const node = this.node(id);
		this.checkRename(node, name);
		if (node === this.root || node.fixed) throw new FormError('Rename the form in its code.');
		const edits = renameIn(this.text, node.name, name).filter(edit => edit.start > this.body.open && edit.end < this.body.close);
		const own = this.find(node, 'Name');
		if (own && stringOf(own.value) === node.name) edits.push({ start: own.vs, end: own.ve, text: literal(name) });
		const comment = new RegExp(`^[ \\t]*// ${node.name}[ \\t]*$`, 'm').exec(this.text.slice(this.method.open, this.method.close));
		if (comment) { const at = this.method.open + comment.index + comment[0].indexOf(node.name); edits.push({ start: at, end: at + node.name.length, text: name }); }
		return edits;
	}

	eventList(node) {
		if (node.fixed) return [];
		const known = this.catalog.events(last(node.cls), node === this.root, this.isVisual(node));
		const bound = new Map(this.statements.filter(item => item.kind === 'event' && (node === this.root ? !item.path.includes('.') : item.path.startsWith(`${node.name}.`))).map(item => [last(item.path), /(\w+)\s*\)?$/.exec(item.value)?.[1]]));
		return [...new Set([...Object.keys(known), ...bound.keys()])].map(name => ({ name, handler: bound.get(name), params: known[name] }));
	}
	defaultEvent(node) { return this.spec(node)?.event || (this.isVisual(node) && !node.fixed ? 'Click' : undefined); }
	handlerName(node, event) { return `${node === this.root ? this.className : node.name}_${event}`; }
	setEvent(id, event, handler) {
		const node = this.node(id);
		const found = this.find(node, event, 'event');
		if (!handler) return found ? [this.drop(found)] : [];
		if (found && !/new\s/.test(found.value)) return [{ start: found.vs, end: found.ve, text: this.style.self + handler }];
		const params = this.eventList(node).find(item => item.name === event)?.params;
		const wrap = this.statements.some(item => item.kind === 'event' && /^new\s/.test(item.value)) || !this.statements.some(item => item.kind === 'event') && this.style.full;
		const delegate = this.catalog.DELEGATES[params];
		const value = wrap && delegate ? `new ${this.style.full ? delegate : last(delegate)}(${this.style.self}${handler})` : this.style.self + handler;
		if (found) return [{ start: found.vs, end: found.ve, text: value }];
		const own = this.own(node).filter(item => node !== this.root || item.kind === 'set');
		const at = own.length ? lineEnd(this.text, own.at(-1).e) : this.blockEnd();
		return [{ start: at, end: at, text: this.line(`${this.member(node, event)} += ${value};`) }];
	}
	pageTitle(node) { return node.fixed ? '' : this.get(node, { name: 'Text', type: 'str' }) ?? node.name; }
	activePage(node) { const index = Number(this.find(node, 'SelectedIndex')?.value ?? 0); return node.children[index]; }
	menu() { return undefined; }
	menuTitles(node) { return this.kids(node).map(kid => this.get(kid, { name: 'Text', type: 'str' }) ?? ''); }
	columns(node) { return this.kids(node).map(kid => this.get(kid, { name: 'HeaderText', type: 'str' }) ?? kid.name); }
	fields(node) { return node.fixed ? {} : super.fields(node); }
	others(node) {
		const known = this.fields(node);
		return this.own(node).filter(item => item.kind === 'set' && !(last(item.path) in known) && !/(?:^|\.)(?:Location|Size|ClientSize|Name)$/.test(item.path)).map(item => ({ name: node === this.root ? item.path : item.path.slice(node.name.length + 1), value: item.value.replace(/\s+/g, ' ').slice(0, 200) }));
	}
}
module.exports = { WinForm, stringOf };
