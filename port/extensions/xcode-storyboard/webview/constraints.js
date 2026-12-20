'use strict';

globalThis.StoryboardConstraints = function constraints({ h, send, state, choose }) {
	const relations = [
		{ value: 'equal', label: '=  Equal' },
		{ value: 'lessThanOrEqual', label: '≤  Less Than or Equal' },
		{ value: 'greaterThanOrEqual', label: '≥  Greater Than or Equal' },
	];

	return function constraintEditor(c) {
		const { id: owner, revision } = state.inspect;
		const edit = (field, value) => send({ type: 'setConstraint', id: c.id, field, value, revision });
		const key = field => `constraint-${c.id}-${field}`;
		const row = (label, input) => h('div', { class: 'field' }, h('label', { for: input.id, text: label }), h('div', { class: 'value' }, input));
		const number = (field, label, props) => h('input', {
			type: 'number', id: key(field), 'aria-label': label, step: 'any', value: String(c[field]), ...props,
			onchange: e => {
				if (e.target.value === '') e.target.value = String(c[field]);
				else edit(field, Number(e.target.value));
			},
		});
		const select = (field, label, value, choices) => row(label, h('select', {
			id: key(field), 'aria-label': label, onchange: e => edit(field, e.target.value),
		}, ...choices.map(item => h('option', { value: item.value, text: item.label, selected: item.value === value }))));
		const summary = h('button', {
			class: 'link-summary', 'aria-expanded': String(Boolean(c.fields)), title: c.label,
			onclick: () => send({ type: 'select', id: owner, constraint: c.fields ? undefined : c.id }),
		}, h('span', { class: 'link-label', text: c.label }));
		const constant = number('constant', 'Constant');
		const installed = c.installed ?? c.isActive;
		const panel = h('div', { class: 'connection equation' + (installed ? '' : ' inactive'), 'data-id': c.id },
			h('div', { class: 'equation-heading' }, summary, !c.fields && constant));
		if (!c.fields) return panel;

		const fields = new Map(c.fields.map(field => [field.id, field]));
		const parts = [];
		const pick = id => {
			const field = fields.get(id);
			if (field) parts.push(select(id, field.label, field.value, field.choices));
		};
		pick('firstItem');
		pick('firstAttribute');
		parts.push(select('relation', 'Relation', c.relation, relations));
		pick('secondItem');
		pick('secondAttribute');
		if (fields.has('swapItems')) parts.push(h('div', { class: 'link-end' },
			h('button', { class: 'quiet', text: 'Swap Items', title: 'Invert the equation and its size-class constants', onclick: () => edit('swapItems', true) })));
		if (c.hasSecond) parts.push(row('Multiplier', h('input', { id: key('multiplier'), type: 'text', maxlength: 80,
			value: String(c.multiplier), onchange: e => edit('multiplier', e.target.value.trim()) })));
		parts.push(row('Constant', constant), row('Priority', number('priority', 'Priority', { min: 1, max: 1000, step: 1 })));
		if (fields.has('identifier')) parts.push(row('Identifier', h('input', { id: key('identifier'), type: 'text', maxlength: 256,
			value: fields.get('identifier').value, placeholder: 'Optional', onchange: e => edit('identifier', e.target.value) })));
		const check = (label, value, commit) => h('label', { class: 'equation-check' },
			h('input', { type: 'checkbox', 'aria-label': label, checked: value, onchange: e => commit(e.target.checked) }), label);
		if (fields.has('placeholder')) parts.push(check('Remove at Build Time', fields.get('placeholder').value, value => edit('placeholder', value)));
		const varies = c.installed !== undefined;
		parts.push(check('Installed', installed, value => varies
			? send({ type: 'setVariation', id: c.id, revision, key: 'default', field: 'installed', value })
			: edit('isActive', value)));
		const variations = varies && h('button', { class: 'quiet', text: 'Size Classes…', title: 'Change the installed state or constant for a size class',
			onclick: () => { state.tab = 'traits'; choose(owner, c.id); } });
		const remove = h('button', { class: 'danger', text: 'Delete', 'aria-label': `Delete constraint ${c.label}`,
			onclick: () => send({ type: 'removeConstraint', id: c.id, revision }) });
		panel.append(h('div', { class: 'link-fields' }, ...parts, h('div', { class: 'link-end' }, variations, remove)));
		return panel;
	};
};

globalThis.StoryboardConstraintAdder = function adder({ h, state, send, sceneOfId, pair }) {
	const title = s => s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());
	const row = (label, input) => h('div', { class: 'field' }, h('label', { for: input.id, text: label }), h('div', { class: 'value' }, input));
	const select = (name, values) => h('select', { id: 'constraint-new-' + name }, ...values.map(option => {
		const [value, text] = Array.isArray(option) ? option : [option, title(option)];
		return h('option', { value, text });
	}));
	return function constraintAdder(data) {
		const { id, size: { frame, parent, safeArea, guides = [] } } = data;
		const target = state.second && sceneOfId(state.second);
		const other = target && target.scene === sceneOfId(id)?.scene && target.node;
		const sibling = other && other.id !== parent;
		const edges = ['top', 'leading', 'bottom', 'trailing', 'left', 'right'];
		const kinds = [];
		if (sibling) kinds.push('align', ['equal', 'Equal Size'], ['spacing', 'Spacing']);
		if (safeArea) kinds.push(['safe', 'Pin to Safe Area']);
		if (parent) kinds.push(['pin', 'Pin to Superview'], ['margin', 'Pin to Margins'], ['center', 'Center in Superview']);
		for (const { key } of guides) kinds.push([key, key === 'keyboard' ? 'Pin Above Keyboard' : 'Pin to ' + title(key)]);
		kinds.push('width', 'height', 'aspectRatio');
		if (other && !sibling) kinds.push('align', ['equal', 'Equal Size']);
		const kind = select('kind', kinds);
		if (other && !sibling) kind.value = 'pin';
		const options = h('div');
		const constant = h('input', { id: 'constraint-new-constant', type: 'number', step: 'any', required: true });
		const ratio = h('input', { id: 'constraint-new-ratio', type: 'text', maxlength: 24, required: true, value: '16:9' });
		const axis = select('axis', [['both', 'Both Axes'], ['x', 'Horizontally'], ['y', 'Vertically']]);
		const edge = select('edge', edges);
		const attr = select('attribute', [...edges, 'centerX', 'centerY', 'firstBaseline', ['baseline', 'Last Baseline']]);
		const dimension = select('dimension', ['width', 'height']);
		const add = h('button', { class: 'primary', text: 'Add Constraint', onclick: () => {
			const k = kind.value;
			if (options.contains(constant) && !constant.reportValidity()) return;
			const base = { view: id, constant: Number(constant.value) };
			let spec;
			if (k === 'aspectRatio') {
				if (!ratio.reportValidity()) return;
				spec = { kind: 'ratio', view: id, ratio: ratio.value.trim() };
			} else if (k === 'width' || k === 'height') spec = { kind: 'size', ...base, attribute: k };
			else if (k === 'center') spec = { kind: 'center', ...base, axis: axis.value };
			else if (k === 'equal' || k === 'align') spec = { kind: k, views: [id, other.id], attribute: k === 'equal' ? dimension.value : attr.value, constant: base.constant };
			else {
				const to = guides.find(g => g.key === k)?.id ?? (k === 'spacing' ? other.id : k === 'safe' ? 'safeArea' : 'superview');
				spec = { kind: 'pin', ...base, edge: k === 'keyboard' ? 'bottom' : edge.value, to, margin: k === 'margin' };
			}
			send({ type: 'addConstraint', revision: data.revision, spec });
		} });
		const update = () => {
			const k = kind.value;
			const rows = [];
			if (k === 'center') rows.push(row('Axis', axis));
			else if (k === 'align') rows.push(row('Attribute', attr));
			else if (k === 'equal') rows.push(row('Dimension', dimension));
			else if (k === 'aspectRatio') rows.push(row('Ratio', ratio));
			else if (k !== 'width' && k !== 'height' && k !== 'keyboard') rows.push(row('Edge', edge));
			if (k !== 'aspectRatio' && (k !== 'center' || axis.value !== 'both')) {
				const distance = ['safe', 'pin', 'margin', 'spacing'].includes(k) || guides.some(g => g.key === k);
				const fixed = k === 'width' || k === 'height';
				constant.value = String(fixed ? frame[k] : distance ? 8 : 0);
				rows.push(row(fixed ? 'Constant' : 'Offset', constant));
			}
			options.replaceChildren(...rows);
		};
		kind.onchange = axis.onchange = update;
		update();
		const targetRow = other && h('div', { class: 'constraint-target' },
			h('span', { text: other.name, title: other.name }),
			h('button', { class: 'quiet', text: '×', 'aria-label': 'Clear Second Item', onclick: () => pair(id) }));
		return h('div', { class: 'constraint-new' }, targetRow, row('Kind', kind), options,
			h('div', { class: 'link-end' }, add),
			!other && h('div', { class: 'hint', text: 'Control-drag or Shift-click another view to align, match sizes or set spacing.' }));
	};
};
