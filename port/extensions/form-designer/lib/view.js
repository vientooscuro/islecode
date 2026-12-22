'use strict';
// A form as the page draws it: one flat list of plain values, sizes worked out here where the format knows how.
const { lookFor } = require('./looks');

const HOLDS = new Set(['panel', 'group', 'tabs', 'spacer', 'form', 'toolbar', 'image', 'button']);

function describe(form, { standIns, bases, measured } = {}) {
	const { catalog, toolkit } = form;
	const sizes = form.sizes = new Map([[form.root.id, form.frame(form.root)]]);
	const nodes = [];
	const unknown = new Set();
	const visit = (node, inLayout) => {
		const visual = form.isVisual(node);
		const layout = form.layoutOf?.(node);
		if (inLayout && measured?.has(node.id)) sizes.set(node.id, { ...form.frame(node), ...measured.get(node.id) });
		const frames = visual && !layout ? form.place(node) : {};
		for (const [id, frame] of Object.entries(frames)) sizes.set(id, frame);
		const found = node === form.root ? { look: 'form' } : lookFor(form.shortClass(node.cls), { classes: catalog.classes, standIns: { ...standIns, ...(standIns?.[node.cls] ? { [form.shortClass(node.cls)]: standIns[node.cls] } : {}) }, bases: bases ?? form.promoted });
		if (!visual && (found.standIn || found.look === 'unknown')) { found.look = 'component'; delete found.standIn; }
		// A leaf's look cannot hold others: a container of another vendor is a panel until the user or its base says more.
		if (visual && found.standIn !== 'chosen' && (found.standIn || found.look === 'unknown') && !HOLDS.has(found.look) && form.kids(node).some(kid => form.isVisual(kid))) Object.assign(found, { look: 'panel', standIn: 'name' });
		if (found.standIn || found.look === 'unknown') unknown.add(form.shortClass(node.cls));
		const kids = form.kids(node);
		const isPage = Boolean(node.parent && form.spec(node.parent)?.page);
		const grown = inLayout || isPage ? form.stretch?.(node) : undefined;
		const spec = form.spec(node);
		const get = (name, type) => { const field = form.fields(node)[name]; return field ? form.get(node, field) ?? field.fallback : type && form.get(node, { name, type }); };
		const textName = form.textField(node), itemsName = form.itemsField(node);
		const text = visual || node.parent === form.root || spec?.text ? textName && get(textName) : undefined;
		const itemList = itemsName && get(itemsName);
		const font = form.fontOf ? form.fontOf(node) : get('Font') ?? get('font');
		const color = form.css(get('ForeColor') ?? get('textFill') ?? get('foreground') ?? get('Foreground') ?? get('fill'));
		const back = form.css(get('BackColor') ?? get('background') ?? get('Background') ?? (toolkit === 'vcl' || toolkit === 'fmx' ? get('Color') ?? get('Brush.Color') ?? get('Fill.Color') : undefined));
		const checked = get('Checked') ?? get('IsChecked') ?? get('checked') ?? get('selected') ?? (get('State') === 'tssOn' || undefined);
		const vertical = /vertical/i.test(String(get('Orientation') ?? get('orientation') ?? get('Kind') ?? ''));
		const min = Number(get('Min') ?? get('Minimum') ?? get('minimum') ?? get('min') ?? 0), max = Number(get('Max') ?? get('Maximum') ?? get('maximum') ?? get('max') ?? 100);
		const value = Number(get('Position') ?? get('Value') ?? get('value') ?? get('progress') ?? NaN);
		const out = {
			id: node.id, name: node.name, cls: form.shortClass(node.cls), parent: node.parent?.id, children: node.children, ...found,
			visual, container: visual && form.isContainer(node) && !node.fixed || Boolean(node.fixed), removable: form.canRemove(node),
			frame: visual && !inLayout ? sizes.get(node.id) ?? form.frame(node) : visual ? form.frame(node) : undefined,
			auto: inLayout && (layout || kids.some(kid => form.isLayout?.(kid)) || spec?.page) ? form.autoSize?.(node) ?? { w: true, h: true } : undefined,
			margin: inLayout ? form.outer?.(node) : undefined, layout, place: inLayout ? form.placeOf?.(node) : undefined, inset: form.insets?.(node), isLayout: Boolean(form.isLayout?.(node)),
			page: isPage || undefined, tabs: Boolean(spec?.page) || undefined, title: isPage || spec?.isPage ? form.pageTitle?.(node) ?? get('Caption') ?? get('Text') ?? node.name : undefined,
			active: spec?.page ? form.activePage?.(node) : undefined,
			text: text === undefined ? undefined : String(text).slice(0, 2000), items: Array.isArray(itemList) ? itemList.slice(0, 200) : undefined, hint: get('TextHint') ?? get('TextPrompt') ?? get('PlaceholderText') ?? get('Watermark') ?? get('placeholderText') ?? get('promptText'),
			password: /password/i.test(node.cls) || get('UseSystemPasswordChar') === true || get('Password') === true || get('echoMode') === 'QLineEdit::Password' || Boolean(get('PasswordChar')) || undefined,
			checked: checked || undefined, disabled: (get('Enabled') ?? get('enabled') ?? get('IsEnabled')) === false || get('disable') === true || undefined, hidden: (get('Visible') ?? get('visible') ?? get('IsVisible')) === false || undefined,
			vertical: vertical || undefined, part: Number.isFinite(value) && max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : undefined,
			align: textAlign(get('Alignment') ?? get('TextAlign') ?? get('TextSettings.HorzAlign') ?? get('TextAlignment') ?? get('alignment')), shape: get('Shape') ?? (/circle|ellipse/i.test(node.cls) ? 'ellipse' : undefined),
			font, color: spec?.look === 'shape' ? undefined : color, back: spec?.look === 'shape' ? form.css(get('fill') ?? get('Fill')) ?? back : back,
			titles: found.look === 'menubar' || found.look === 'toolbar' || found.look === 'statusbar' ? form.menuTitles?.(node) : undefined, columns: found.look === 'grid' || found.look === 'tree' ? form.columns?.(node) : undefined,
			grow: grown && { w: grown.h, h: grown.v, mainW: grown.growH ?? (toolkit === 'qt' && grown.h), mainH: grown.growV ?? (toolkit === 'qt' && grown.v) },
			dock: visual && !inLayout && !isPage ? form.dockOf(node) : undefined,
			movable: visual && node !== form.root && !node.fixed && !isPage && !form.isLayout?.(node) && form.canMove(node),
			sizable: visual && !isPage && !form.isLayout?.(node) && (!inLayout || (toolkit === 'fxml' && node.src.name !== 'fx:include' || toolkit === 'avalonia')) || node === form.root,
			measure: inLayout && !layout && kids.some(kid => form.isVisual(kid) && (form.dockOf(kid) && !form.isLayout?.(kid) || toolkit === 'fxml' && Object.values(form.anchors(kid)).some(edge => edge !== undefined))) || undefined,
			event: form.defaultEvent(node),
		};
		for (const key of Object.keys(out)) if (out[key] === undefined || out[key] === false) delete out[key];
		nodes.push(out);
		for (const kid of kids) visit(kid, visual && (Boolean(layout) || inLayout && Boolean(form.isLayout?.(kid))));
	};
	visit(form.root, false);
	return { toolkit, label: catalog.label, root: form.root.id, className: form.className, nodes, menu: form.menu?.(), unknown: [...unknown] };
}

const textAlign = value => { const text = Array.isArray(value) ? value.join(' ') : String(value ?? ''); return /right|trailing/i.test(text) ? 'right' : /h?center$|center\b|middlecenter|topcenter|bottomcenter|alignhcenter/i.test(text) ? 'center' : text ? 'left' : undefined; };

const palette = catalog => Object.entries(catalog.classes).filter(([, spec]) => spec.group).map(([cls, spec]) => ({ cls, name: cls.split('.').at(-1), group: spec.group, look: spec.look, size: spec.size, layout: spec.layout === true || undefined }));

/** The properties of the selection: those that every component has, a value that differs left out. */
function inspect(form, ids) {
	const nodes = ids.map(id => form.nodes.get(id)).filter(Boolean);
	if (!nodes.length) return undefined;
	const [first, ...rest] = nodes;
	const fields = Object.values(form.fields(first)).filter(field => !field.hidden && rest.every(node => form.fields(node)[field.name]?.type === field.type)).map(field => {
		const values = nodes.map(node => form.get(node, field));
		const mixed = values.some(value => JSON.stringify(value) !== JSON.stringify(values[0]));
		return { name: field.name, type: field.type, options: field.type === 'ref' ? form.names() : field.options, value: mixed ? undefined : values[0], fallback: field.fallback, mixed: mixed || undefined, css: field.type === 'color' && !mixed ? form.css(values[0]) : undefined };
	});
	const single = nodes.length === 1;
	return {
		ids: nodes.map(node => node.id), name: single ? first.name : `${nodes.length} components`, cls: single ? first.cls : '', single, isRoot: first === form.root, canRename: single && !first.fixed && (first !== form.root || form.toolkit === 'qt') && first.src.kind !== 'inherited',
		title: single && form.setPageTitle && form.isPage?.(first) ? form.pageTitle(first) : undefined, fields, frame: single && form.isVisual(first) ? form.sizes?.get(first.id) ?? form.frame(first) : undefined,
		events: single ? form.eventList(first).map(({ name, handler, auto }) => ({ name, handler, auto })) : [], others: single ? form.others(first) : [], colors: Object.entries(form.catalog.COLORS ?? {}),
	};
}

module.exports = { describe, inspect, palette };
