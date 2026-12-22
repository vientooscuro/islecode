'use strict';
// The text form files of C++Builder and Delphi: .dfm (VCL) and .fmx (FireMonkey), one grammar (Free Pascal's
// rtl/objpas/classes/parser.inc and ObjectTextToBinary read the same).
const { Form } = require('./form');
const { FormError, need, lineStart, lineEnd, indentAt, outermost, eolOf, applyEdits, round } = require('./util');

const TOKEN = /\s+|'(?:[^'\r\n]|'')*'|#\$?[0-9a-fA-F]+|\$[0-9a-fA-F]+|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[sSdDcC]?(?![\w.])|[A-Za-z_\u0080-\uffff][\w.\u0080-\uffff]*|[^\s]/y;
const MAX_DEPTH = 200;

function lex(text) {
	const tokens = [];
	TOKEN.lastIndex = text.charCodeAt(0) === 0xfeff ? 1 : 0;
	while (TOKEN.lastIndex < text.length) {
		const s = TOKEN.lastIndex;
		const [raw] = TOKEN.exec(text);
		const first = raw.charCodeAt(0);
		if (first <= 32) continue;
		if (raw === '{') {
			// A picture: hexadecimal digits up to the brace.
			const close = text.indexOf('}', s);
			if (close === -1) throw new FormError('A picture in the form file has no end.');
			tokens.push({ k: 'bin', s, e: close + 1 });
			TOKEN.lastIndex = close + 1;
			continue;
		}
		const k = raw[0] === "'" && raw.length > 1 || raw[0] === '#' && raw.length > 1 ? 'str' : /^[$\d]|^-\d/.test(raw) && raw !== '$' ? 'num' : /^[A-Za-z_\u0080-\uffff]/.test(raw) ? 'id' : raw;
		tokens.push({ k, raw, s, e: s + raw.length });
	}
	return tokens;
}

const unquote = raw => raw[0] === '#' ? String.fromCharCode(raw[1] === '$' ? parseInt(raw.slice(2), 16) : parseInt(raw.slice(1), 10)) : raw.slice(1, -1).replaceAll("''", "'");

function parse(text) {
	if (/^(?:TPF0|\u00ff|\ufffd\n)/.test(text)) throw new FormError('This form is saved in the binary format. In RAD Studio, right-click the form, choose Text DFM and save it.');
	const tokens = lex(text);
	let at = 0;
	const fail = token => {
		const offset = (token ?? tokens.at(-1))?.s ?? 0;
		throw new FormError(`Line ${text.slice(0, offset).split('\n').length} of the form file cannot be read.`);
	};
	const take = kind => { const token = tokens[at]; if (!token || token.k !== kind) fail(token); at++; return token; };
	const word = (...words) => tokens[at]?.k === 'id' && words.includes(tokens[at].raw.toLowerCase());

	function value(depth) {
		const token = tokens[at];
		if (!token || depth > MAX_DEPTH) fail(token);
		at++;
		if (token.k === 'str') {
			let last = token, v = unquote(token.raw);
			for (;;) {
				const next = tokens[at];
				if (next?.k === 'str' && next.s === last.e) { v += unquote(next.raw); last = next; at++; }
				else if (next?.k === '+' && tokens[at + 1]?.k === 'str') { last = tokens[at + 1]; v += unquote(last.raw); at += 2; }
				else break;
			}
			return { t: 'str', v, s: token.s, e: last.e };
		}
		if (token.k === 'num') return { t: 'num', v: token.raw[0] === '$' ? parseInt(token.raw.slice(1), 16) : parseFloat(token.raw), s: token.s, e: token.e };
		if (token.k === 'id') return { t: 'id', v: token.raw, s: token.s, e: token.e };
		if (token.k === 'bin') return { t: 'bin', s: token.s, e: token.e };
		if (token.k === '[' || token.k === '(') {
			const close = token.k === '[' ? ']' : ')';
			const v = [];
			while (tokens[at]?.k !== close) {
				if (tokens[at]?.k === ',') { at++; continue; }
				v.push(value(depth + 1));
			}
			return { t: token.k === '[' ? 'set' : 'list', v, s: token.s, e: tokens[at++].e };
		}
		if (token.k === '<') {
			const v = [];
			while (tokens[at]?.k !== '>') {
				if (!word('item')) fail(tokens[at]);
				at++;
				if (tokens[at]?.k === '[') { at++; take('num'); take(']'); }
				const item = [];
				while (!word('end')) item.push(property(depth + 1));
				at++;
				v.push(item);
			}
			return { t: 'items', v, s: token.s, e: tokens[at++].e };
		}
		return fail(token);
	}
	function property(depth) {
		const name = take('id');
		take('=');
		const found = value(depth);
		return { name: name.raw, s: name.s, e: found.e, value: found };
	}
	function object(depth) {
		const start = tokens[at];
		if (!word('object', 'inherited', 'inline') || depth > MAX_DEPTH) fail(start);
		at++;
		const first = take('id');
		const node = { kind: start.raw.toLowerCase(), s: start.s, props: [], kids: [] };
		if (tokens[at]?.k === ':') {
			at++;
			const cls = take('id');
			Object.assign(node, { name: first.raw, ns: first.s, ne: first.e, cls: cls.raw, headEnd: cls.e });
		} else Object.assign(node, { name: '', cls: first.raw, headEnd: first.e });
		if (tokens[at]?.k === '[') { at++; take('num'); node.headEnd = take(']').e; }
		while (!word('object', 'inherited', 'inline', 'end')) node.props.push(property(depth));
		while (!word('end')) node.kids.push(object(depth + 1));
		const end = tokens[at++];
		return Object.assign(node, { endAt: end.s, e: end.e });
	}
	const root = object(0);
	if (at < tokens.length) fail(tokens[at]);
	return root;
}

/** A Delphi string literal: ASCII only, long texts over several lines as the IDE writes them. */
function quote(value, indent = '', eol = '\n') {
	if (value === '') return "''";
	const parts = [];
	for (let i = 0; i < value.length; i += 64) {
		let out = '', open = false;
		for (const char of value.slice(i, i + 64).split('')) {
			const code = char.charCodeAt(0);
			const plain = code >= 32 && code < 127;
			if (plain !== open) { out += "'"; open = plain; }
			out += plain ? char === "'" ? "''" : char : `#${code}`;
		}
		parts.push(out + (open ? "'" : ''));
	}
	return parts.length === 1 ? parts[0] : parts.map(part => `${eol}${indent}  ${part}`).join(' +');
}

const ORDER = ['Left', 'Top', 'Align', 'Position.X', 'Position.Y', 'Anchors', 'Margins.Left', 'Margins.Top', 'Margins.Right', 'Margins.Bottom', 'Width', 'Height', 'Size.Width', 'Size.Height', 'Size.PlatformDefault', 'Hint', 'BorderIcons', 'BorderStyle', 'Caption', 'ClientHeight', 'ClientWidth', 'Color', 'Font.Charset', 'Font.Color', 'Font.Height', 'Font.Name', 'Font.Style', 'TextSettings.Font.Family', 'TextSettings.Font.Size', 'TextSettings.Font.StyleExt', 'Items.Strings', 'Lines.Strings', 'ParentColor', 'ParentFont', 'TabOrder'];
const order = name => { const index = ORDER.indexOf(name); return index === -1 ? (name.startsWith('On') ? 1000 : ORDER.length) : index; };
const WINDOW_FRAME = { w: 16, h: 39 };
const INSETS = { TGroupBox: [2, 17, 2, 2], TPageControl: [4, 26, 4, 4], TTabControl: [0, 26, 0, 0] };
/** Class styles of FireMonkey keep their texts' look unless StyledSettings lets go of it. */
const STYLED = ['Family', 'Size', 'Style', 'FontColor', 'Other'];

class DelphiForm extends Form {
	constructor(text, { fmx = false } = {}) {
		super(text, fmx ? 'fmx' : 'vcl', require(fmx ? './catalog/fmx' : './catalog/vcl'));
		this.fmx = fmx;
		const visit = (src, parent) => {
			const node = this.addNode({ name: src.name, cls: src.cls, src }, parent);
			src.kids.forEach(kid => visit(kid, node));
		};
		visit(parse(text), undefined);
		this.className = this.root.cls;
		const ppi = this.raw(this.root, 'PixelsPerInch');
		this.ppi = !fmx && ppi?.v > 0 ? ppi.v : 96;
		this.scale = this.ppi / 96;
	}

	prop(node, name) { return node.src.props.find(prop => prop.name.toLowerCase() === name.toLowerCase()); }
	raw(node, name) { return this.prop(node, name)?.value; }
	number(node, name) { const found = this.raw(node, name); return found?.t === 'num' ? found.v : undefined; }

	isVisual(node) {
		if (node === this.root) return true;
		const spec = this.spec(node);
		if (spec) return spec.look !== 'component';
		return ['Width', 'Height', 'Size.Width', 'Align', 'ClientWidth'].some(name => this.prop(node, name)) || node.src.kind !== 'object';
	}

	frame(node) {
		const size = this.spec(node)?.size ?? [];
		const pick = (...names) => { for (const name of names) { const found = this.number(node, name); if (found !== undefined) return found; } };
		if (node === this.root) {
			const outer = this.number(node, 'ClientWidth') === undefined && !this.fmx;
			return { x: 0, y: 0, w: pick('ClientWidth') ?? Math.max(40, (pick('Width') ?? 640) - (outer ? WINDOW_FRAME.w : 0)), h: pick('ClientHeight') ?? Math.max(40, (pick('Height') ?? 480) - (outer ? WINDOW_FRAME.h : 0)) };
		}
		return { x: pick('Position.X', 'Left') ?? 0, y: pick('Position.Y', 'Top') ?? 0, w: pick('Size.Width', 'Width') ?? size[0] ?? 100, h: pick('Size.Height', 'Height') ?? size[1] ?? 40 };
	}
	baseName(cls) { return cls.replace(/^T(?=[A-Z])/, ''); }
	dockOf(node) { if (this.spec(node)?.isPage) return 'Contents'; const align = this.raw(node, 'Align')?.v ?? this.spec(node)?.dock; return align && !/^(?:alNone|None|alCustom)$/.test(align) ? align : undefined; }
	sides(node, name, fallback) {
		const [l, t, r, b] = ['Left', 'Top', 'Right', 'Bottom'].map(side => this.number(node, `${name}.${side}`) ?? fallback);
		return { l, t, r, b };
	}
	marginOf(node) {
		if (!this.fmx) return this.raw(node, 'AlignWithMargins')?.v === 'True' ? this.sides(node, 'Margins', 3) : undefined;
		return this.sides(node, 'Margins', 0);
	}
	knowsSize(node) {
		for (let up = node; up; up = up.parent) {
			if (up.src.kind !== 'object' && !['Width', 'ClientWidth', 'Size.Width'].some(name => this.prop(up, name))) return false;
			if (!this.dockOf(up)) return true;
		}
		return true;
	}
	clientRect(node) {
		const { w, h } = super.clientRect(node);
		const bevel = this.shortClass(node.cls) === 'TPanel' && !this.fmx && node !== this.root && this.raw(node, 'BevelOuter')?.v !== 'bvNone' ? 1 : 0;
		const [l, t, r, b] = INSETS[node.cls] ?? [bevel, bevel, bevel, bevel];
		const pad = this.sides(node, 'Padding', 0);
		return { x: l + pad.l, y: t + pad.t, w: Math.max(0, w - l - r - pad.l - pad.r), h: Math.max(0, h - t - b - pad.t - pad.b) };
	}

	get(node, field) {
		const { name, type } = field;
		if (type === 'font') return this.font(node);
		if (type === 'strings') { const list = this.raw(node, `${name}.Strings`); return list?.t === 'list' ? list.v.map(item => String(item.v)) : undefined; }
		const found = this.raw(node, name);
		if (!found) return undefined;
		switch (type) {
			case 'bool': return found.v === 'True' ? true : found.v === 'False' ? false : undefined;
			case 'int': case 'num': return found.t === 'num' ? found.v : undefined;
			case 'set': return found.t === 'set' ? found.v.map(item => item.v) : undefined;
			case 'color': return this.color(found);
			default: return found.t === 'num' || found.t === 'str' || found.t === 'id' ? String(found.v) : undefined;
		}
	}
	color(found) {
		if (found.t === 'id') {
			const argb = /^x([0-9A-F]{8})$/i.exec(found.v);
			return argb ? `#${argb[1].slice(2).toLowerCase()}` : found.v;
		}
		if (found.t !== 'num') return undefined;
		const value = found.v >>> 0;
		const hex = part => part.toString(16).padStart(2, '0');
		return this.fmx ? `#${(value & 0xffffff).toString(16).padStart(6, '0')}` : value > 0xffffff ? undefined : `#${hex(value & 255)}${hex(value >> 8 & 255)}${hex(value >> 16 & 255)}`;
	}
	font(node) {
		const at = this.fmx ? 'TextSettings.Font.' : 'Font.';
		const text = name => this.raw(node, at + name)?.v;
		const height = this.number(node, `${at}Height`);
		const size = this.number(node, `${at}Size`) ?? (height ? Math.abs(height) * 72 / this.ppi : undefined);
		const style = this.raw(node, `${at}Style`)?.v ?? this.raw(node, `${at}StyleExt`)?.v;
		const family = text(this.fmx ? 'Family' : 'Name');
		if (family === undefined && size === undefined && style === undefined) return undefined;
		const has = name => Array.isArray(style) && style.some(item => item.v === name);
		return { family: String(family ?? ''), size: size === undefined ? undefined : Math.round(size * 10) / 10, bold: has('fsBold'), italic: has('fsItalic'), underline: has('fsUnderline') };
	}

	indent(node) { return `${indentAt(this.text, node.src.s)}  `; }
	/** One line of the file: replaced, added in the IDE's order, or removed. */
	line(node, name, raw) {
		const eol = eolOf(this.text);
		const found = this.prop(node, name);
		if (raw === undefined) return found ? [{ start: lineStart(this.text, found.s), end: lineEnd(this.text, found.e), text: '' }] : [];
		if (found) return this.text.slice(found.value.s, found.value.e) === raw ? [] : [{ start: found.value.s, end: found.value.e, text: raw }];
		const later = node.src.props.find(prop => order(prop.name) > order(name));
		const start = later ? lineStart(this.text, later.s) : lineEnd(this.text, node.src.props.at(-1)?.e ?? node.src.headEnd);
		return [{ start, end: start, text: `${this.indent(node)}${name} =${raw.startsWith('\n') || raw.startsWith('\r') ? '' : ' '}${raw}${eol}` }];
	}
	num(value) { return this.fmx ? value.toFixed(18) : String(round(value)); }

	literal(node, field, value) {
		const eol = eolOf(this.text);
		switch (field.type) {
			case 'bool': return value ? 'True' : 'False';
			case 'int': return String(value);
			case 'num': return this.num(value);
			case 'enum': return value;
			case 'set': return `[${value.join(', ')}]`;
			case 'color': {
				if (!value.startsWith('#')) return value;
				const [r, g, b] = [1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16));
				return this.fmx ? `xFF${value.slice(1).toUpperCase()}` : String(b * 65536 + g * 256 + r);
			}
			default: {
				const found = this.raw(node, field.name);
				// A reference to another component is a bare name.
				if (found?.t === 'id' || !found && /^(?:DataSource|DataSet|ActivePage|ActiveTab|Associate|Images|PopupMenu)$/.test(field.name)) {
					if (!/^[A-Za-z_][\w.]*$/.test(value)) throw new FormError(`${field.name} takes the name of a component.`);
					return value;
				}
				return quote(value, this.indent(node), eol);
			}
		}
	}

	set(node, field, value) {
		const { name, type } = field;
		if (type === 'font') return this.setFont(node, value);
		if (type === 'strings') {
			if (!value?.length) return this.line(node, `${name}.Strings`, undefined);
			const eol = eolOf(this.text), inner = `${this.indent(node)}  `;
			return this.line(node, `${name}.Strings`, `(${eol}${value.map(item => inner + quote(item, inner, eol).replace(/^\s+/, '')).join(eol)})`);
		}
		const gone = value === undefined || (this.same(value, field.fallback) && node.src.kind === 'object');
		const edits = this.line(node, name, gone ? undefined : this.literal(node, field, value));
		if (name === 'Color' && !this.fmx && !gone) {
			if ('ParentColor' in this.fields(node)) edits.push(...this.line(node, 'ParentColor', 'False'));
			if (node.cls === 'TPanel') edits.push(...this.line(node, 'ParentBackground', 'False'));
		}
		return edits;
	}
	setFont(node, value) {
		const at = this.fmx ? 'TextSettings.Font.' : 'Font.';
		if (!value) return [...node.src.props.filter(prop => prop.name.startsWith(at)).flatMap(prop => this.line(node, prop.name, undefined)), ...(this.fmx || node === this.root ? [] : this.line(node, 'ParentFont', undefined))];
		const styles = [value.bold && 'fsBold', value.italic && 'fsItalic', value.underline && 'fsUnderline'].filter(Boolean);
		if (this.fmx) {
			const kept = this.raw(node, 'StyledSettings')?.v?.map(item => item.v) ?? STYLED;
			return [
				...this.line(node, 'StyledSettings', `[${kept.filter(item => !['Family', 'Size', 'Style'].includes(item)).join(', ')}]`),
				...this.line(node, `${at}Family`, quote(value.family)), ...this.line(node, `${at}Size`, this.num(value.size)),
				...this.line(node, `${at}StyleExt`, undefined), ...this.line(node, `${at}Style`, styles.length ? `[${styles.join(', ')}]` : undefined),
			];
		}
		return [
			...(this.prop(node, 'Font.Charset') ? [] : this.line(node, 'Font.Charset', 'DEFAULT_CHARSET')), ...(this.prop(node, 'Font.Color') ? [] : this.line(node, 'Font.Color', 'clWindowText')),
			...this.line(node, 'Font.Height', String(-round(value.size * this.ppi / 72))), ...this.line(node, 'Font.Size', undefined), ...this.line(node, 'Font.Name', quote(value.family)), ...this.line(node, 'Font.Style', `[${styles.join(', ')}]`),
			...(node === this.root ? [] : this.line(node, 'ParentFont', 'False')),
		];
	}

	setFrame(id, rect) {
		const node = this.node(id);
		const put = (value, ...names) => value === undefined ? [] : this.line(node, names.find(name => this.prop(node, name)) ?? names[0], this.fmx && node !== this.root && !/^(?:Left|Top)$/.test(names[0]) ? this.num(value) : String(round(value)));
		if (node === this.root) {
			const outer = !this.prop(node, 'ClientWidth') && this.prop(node, 'Width');
			return [...put(rect.w === undefined ? undefined : rect.w + (outer ? WINDOW_FRAME.w : 0), 'ClientWidth', 'Width'), ...put(rect.h === undefined ? undefined : rect.h + (outer ? WINDOW_FRAME.h : 0), 'ClientHeight', 'Height')];
		}
		if (!this.isVisual(node)) return [...put(rect.x, 'Left'), ...put(rect.y, 'Top')];
		if (!this.fmx) return [...put(rect.x, 'Left'), ...put(rect.y, 'Top'), ...put(rect.w, 'Width'), ...put(rect.h, 'Height')];
		return [...put(rect.x, 'Position.X'), ...put(rect.y, 'Position.Y'), ...put(rect.w, 'Size.Width', 'Width'), ...put(rect.h, 'Size.Height', 'Height'), ...(rect.w === undefined && rect.h === undefined || this.prop(node, 'Width') ? [] : this.line(node, 'Size.PlatformDefault', 'False'))];
	}

	add(parentId, cls, rect = {}) {
		const parent = this.node(parentId);
		const spec = need(this.catalog.classes[cls], 'Unknown component.');
		const name = this.freshName(cls);
		const eol = eolOf(this.text), indent = this.indent(parent), inner = `${indent}  `;
		const [w, h] = [rect.w ?? spec.size[0], rect.h ?? spec.size[1]];
		const visual = spec.look !== 'component';
		const lines = [];
		if (spec.isPage) lines.push(...(this.fmx ? [`Text = '${name}'`] : [`Caption = '${name}'`]));
		else if (!visual || !this.fmx) {
			lines.push(`Left = ${round(rect.x ?? 8)}`, `Top = ${round(rect.y ?? 8)}`);
			if (visual) lines.push(`Width = ${round(w)}`, `Height = ${round(h)}`);
			if (spec.dock === 'alBottom') lines.push('Panels = <>');
			if ('Caption' in spec.fields) lines.push(`Caption = '${name}'`);
		} else {
			if (spec.dock) lines.push(`Align = ${spec.dock}`);
			lines.push(`Position.X = ${this.num(rect.x ?? 8)}`, `Position.Y = ${this.num(rect.y ?? 8)}`, `Size.Width = ${this.num(w)}`, `Size.Height = ${this.num(h)}`, 'Size.PlatformDefault = False');
			if ('Text' in spec.fields && !/^(?:TEdit|TComboEdit)$/.test(cls)) lines.push(`Text = '${name}'`);
		}
		if ('TabOrder' in spec.fields) lines.push(`TabOrder = ${this.kids(parent).filter(kid => this.prop(kid, 'TabOrder')).length}`);
		const start = lineStart(this.text, parent.src.endAt);
		return { name, edits: [{ start, end: start, text: [`${indent}object ${name}: ${cls}`, ...lines.map(line => inner + line), `${indent}end`, ''].join(eol) }] };
	}

	canRemove(node) { return node !== this.root && node.src.kind !== 'inherited'; }
	block(node) { return { start: lineStart(this.text, node.src.s), end: lineEnd(this.text, node.src.e) }; }
	remove(ids) {
		const gone = this.closure(ids);
		const names = new Set([...gone].map(node => node.name).filter(Boolean));
		const edits = [...gone].map(node => ({ ...this.block(node), text: '' }));
		// What pointed at a deleted component points at nothing.
		for (const node of this.nodes.values()) if (!gone.has(node)) for (const prop of node.src.props) if (prop.value.t === 'id' && !prop.name.startsWith('On') && names.has(prop.value.v)) edits.push(...this.line(node, prop.name, undefined));
		return outermost(edits);
	}

	move(id, parentId, { x, y, before } = {}) {
		const node = this.node(id), parent = this.node(parentId);
		if (!this.canRemove(node) || this.isInside(node, parent)) throw new FormError('The component cannot go there.');
		const block = this.block(node);
		const placed = x === undefined ? [] : this.setFrame(id, { x, y });
		let slice = applyEdits(this.text.slice(block.start, block.end), placed.map(edit => ({ start: edit.start - block.start, end: edit.end - block.start, text: edit.text })));
		const from = indentAt(this.text, node.src.s), to = this.indent(parent);
		slice = slice.split('\n').map(line => line.startsWith(from) ? to + line.slice(from.length) : line).join('\n');
		if (!slice.endsWith('\n')) slice += eolOf(this.text);
		const next = before && this.node(before);
		const start = lineStart(this.text, next && next.parent === parent ? next.src.s : parent.src.endAt);
		if (start === block.start || start === block.end) return placed;
		return [{ ...block, text: '' }, { start, end: start, text: slice }];
	}

	rename(id, name) {
		const node = this.node(id);
		this.checkRename(node, name);
		if (!node.src.ns || node.src.kind === 'inherited') throw new FormError('This component is named in the form it comes from.');
		if (node === this.root) throw new FormError('Rename the form in its code.');
		const edits = [{ start: node.src.ns, end: node.src.ne, text: name }];
		const own = this.fmx ? 'Text' : 'Caption';
		if (this.raw(node, own)?.v === node.name) edits.push(...this.line(node, own, quote(name)));
		for (const other of this.nodes.values()) for (const prop of other.src.props) if (prop.value.t === 'id' && prop.value.v === node.name && !prop.name.startsWith('On')) edits.push({ start: prop.value.s, end: prop.value.e, text: name });
		return edits;
	}

	eventList(node) {
		const known = this.catalog.events(node.cls, node === this.root, this.isVisual(node));
		const names = [...new Set([...Object.keys(known), ...node.src.props.filter(prop => /^On[A-Z]/.test(prop.name) && prop.value.t === 'id').map(prop => prop.name)])];
		return names.map(name => ({ name, handler: this.raw(node, name)?.v, params: known[name] }));
	}
	defaultEvent(node) { return this.spec(node)?.event || (this.isVisual(node) ? 'OnClick' : undefined); }
	/** RAD Studio's name: `Button1Click`, `FormCreate`. */
	handlerName(node, event) { return `${node === this.root ? 'Form' : node.name}${event.replace(/^On/, '')}`; }
	setEvent(id, event, handler) { return this.line(this.node(id), event, handler); }

	others(node) {
		const known = this.fields(node);
		const covered = prop => /^(?:Left|Top|Width|Height|ClientWidth|ClientHeight|Position\.[XY]|Size\.\w+|On[A-Z]\w*|(?:TextSettings\.)?Font\..*|StyledSettings)$/.test(prop.name) || prop.name in known || prop.name.replace(/\.Strings$/, '') in known;
		return node.src.props.filter(prop => !covered(prop)).map(prop => ({ name: prop.name, value: prop.value.t === 'bin' ? '(picture)' : this.text.slice(prop.value.s, Math.min(prop.value.e, prop.value.s + 200)) }));
	}

	menu() {
		const main = this.kids(this.root).find(node => node.cls === 'TMainMenu');
		return main && this.kids(main).map(item => String(this.raw(item, this.fmx ? 'Text' : 'Caption')?.v ?? ''));
	}
	activePage(node) { return this.raw(node, this.fmx ? 'ActiveTab' : node.cls === 'TCardPanel' ? 'ActiveCard' : 'ActivePage')?.v; }
}

module.exports = { DelphiForm, parse, quote };
