'use strict';
// What every format has in common. A format parses its text into nodes and answers questions about them; each change
// returns text edits and leaves the parsed form alone, so the next parse is the only state.
// Node: { id, name, cls, parent, children: [id], src }.
const { FormError, need, checkName, freshName } = require('./util');
const { dock } = require('./dock');

class Form {
	constructor(text, toolkit, catalog) {
		this.text = text;
		this.toolkit = toolkit;
		this.catalog = catalog;
		this.nodes = new Map();
		this.className = '';
	}

	addNode(node, parent) {
		const named = node.name && !this.nodes.has(node.name) ? node.name : undefined;
		node.id = named ?? `${parent?.id ?? ''}/${node.cls}[${parent ? parent.children.length : 0}]`;
		node.parent = parent;
		node.children = [];
		this.nodes.set(node.id, node);
		if (parent) parent.children.push(node.id);
		else this.root = node;
		return node;
	}

	node(id) { return need(this.nodes.get(id), 'The component is gone.'); }
	kids(node) { return node.children.map(id => this.nodes.get(id)); }
	names() { return [...this.nodes.values()].map(node => node.name).filter(Boolean); }
	spec(node) { return node === this.root ? this.catalog.form : this.catalog.classes[this.shortClass(node.cls)]; }
	shortClass(cls) { return cls; }
	fields(node) { return { ...(node === this.root ? {} : this.catalog.base), ...(this.spec(node)?.fields ?? {}) }; }
	isContainer(node) { return node === this.root || Boolean(this.spec(node)?.container) || (!this.spec(node) && node.children.length > 0); }
	isVisual(node) { return this.spec(node) ? this.spec(node).look !== 'component' : true; }
	canRemove(node) { return node !== this.root; }
	canMove() { return true; }
	css(value) { return typeof value !== 'string' ? undefined : value.startsWith('#') ? value : this.catalog.COLORS?.[value]; }
	textField(node) { return this.spec(node)?.text ?? ['Caption', 'Text', 'text', 'title', 'windowTitle'].find(name => name in this.fields(node)); }
	itemsField(node) { return this.spec(node)?.items ?? Object.values(this.fields(node)).find(field => field.type === 'strings')?.name; }
	/** The name a new component of the class gets: `Button1`. */
	freshName(cls) { return freshName(this.names(), this.baseName(cls)); }
	baseName(cls) { return this.shortClass(cls).split('.').at(-1); }

	/** The value checked for the field's type, or undefined to reset it. */
	coerce(field, value) {
		if (value === undefined || value === null) return undefined;
		const bad = () => { throw new FormError(`${field.name} does not take this value.`); };
		switch (field.type) {
			case 'bool': return typeof value === 'boolean' ? value : bad();
			case 'int': return Number.isSafeInteger(value) && Math.abs(value) < 2 ** 31 ? value : bad();
			case 'num': return Number.isFinite(value) && Math.abs(value) < 1e12 ? value : bad();
			case 'enum': return field.options.includes(value) ? value : bad();
			case 'set': return Array.isArray(value) && value.every(item => field.options.includes(item)) ? field.options.filter(item => value.includes(item)) : bad();
			case 'strings': return Array.isArray(value) && value.length <= 10000 && value.every(item => typeof item === 'string' && !/[\r\n]/.test(item)) ? value : bad();
			case 'color': return typeof value === 'string' && (/^#[0-9a-f]{6}$/i.test(value) || value in (this.catalog.COLORS ?? {})) ? value.startsWith('#') ? value.toLowerCase() : value : bad();
			case 'font': return typeof value === 'object' && typeof value.family === 'string' && value.family.length < 128 && !/["\r\n]/.test(value.family) && value.size > 0 && value.size < 1000
				? { family: value.family, size: value.size, bold: Boolean(value.bold), italic: Boolean(value.italic), underline: Boolean(value.underline) } : bad();
			default: return typeof value === 'string' && value.length <= 100000 ? value : bad();
		}
	}

	field(node, name) { return need(this.fields(node)[name], `${name} is not a property of this component.`); }
	setChecked(id, name, value) {
		const node = this.node(id);
		const field = this.field(node, name);
		return this.set(node, field, this.coerce(field, value));
	}
	same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

	/** The frames of a container's children after docking: `{ id: { x, y, w, h } }`. */
	place(container) {
		const kids = this.kids(container).filter(kid => this.isVisual(kid) && this.frame(kid)).map(kid => ({ id: kid.id, ...this.frame(kid), dock: this.dockOf(kid), margin: this.marginOf(kid) }));
		if (!this.knowsSize(container) || !kids.some(kid => kid.dock)) return Object.fromEntries(kids.map(({ id, x, y, w, h }) => [id, { x, y, w, h }]));
		return dock(kids, this.clientRect(container), this.toolkit);
	}
	dockOf() { return undefined; }
	marginOf() { return undefined; }
	/** Whether the container's size is in the file, not in the form it inherits from. */
	knowsSize() { return true; }
	clientRect(node) {
		const { w, h } = this.sizes?.get(node.id) ?? this.frame(node) ?? { w: 0, h: 0 };
		return { x: 0, y: 0, w, h };
	}

	checkRename(node, name) {
		checkName(name);
		if (name !== node.name && this.names().some(other => other !== node.name && other.toLowerCase() === name.toLowerCase())) throw new FormError(`${name} is taken.`);
		return name;
	}

	/** The components that go with `ids`: their children too, none twice, never the form. */
	closure(ids) {
		const found = new Set();
		const visit = node => { found.add(node); this.kids(node).forEach(visit); };
		for (const id of ids) {
			const node = this.node(id);
			if (!this.canRemove(node)) throw new FormError(`${node.name || node.cls} cannot be deleted here.`);
			visit(node);
		}
		return found;
	}
	tops(ids) {
		const set = new Set(ids);
		return [...set].map(id => this.node(id)).filter(node => { for (let up = node.parent; up; up = up.parent) if (set.has(up.id)) return false; return true; });
	}
	isInside(node, container) { for (let up = container; up; up = up.parent) if (up === node) return true; return false; }
}

module.exports = { Form };
