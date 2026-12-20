'use strict';

// Both inspectors edit the same XML attribute. Discovery offers typed overrides without instantiating project classes.
globalThis.StoryboardRuntime = function runtime({ h, send, colorControl }) {
	const labels = new Map([
		['string', 'String'], ['number', 'Number'], ['boolean', 'Boolean'], ['color', 'Color'], ['image', 'Image'],
		['point', 'Point'], ['size', 'Size'], ['rect', 'Rect'], ['nil', 'Nil'],
	]);
	const coordinates = new Map([['point', ['x', 'y']], ['size', ['width', 'height']], ['rect', ['x', 'y', 'width', 'height']]]);
	const labelOf = key => key.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());

	function control(type, name, value, update, id) {
		const props = { 'aria-label': name };
		const node = h('div', { class: 'value' });
		let get;
		if (type === 'color') {
			let color = value ?? { kind: 'default' };
			const field = colorControl({ label: name, value: color }, id, next => {
				color = next;
				update?.(next);
			});
			return { node: field.node, get: () => color };
		}
		if (coordinates.has(type)) {
			const inputs = coordinates.get(type).map(axis => {
				const input = h('input', { type: 'number', 'aria-label': `${name} ${axis}`, step: 'any', placeholder: '0', value: value?.[axis], onchange: () => update?.(get()) });
				node.append(h('label', {}, h('span', { text: axis[0].toUpperCase() }), input));
				return [axis, input];
			});
			node.classList.add('coordinates');
			get = () => Object.fromEntries(inputs.map(([axis, input]) => [axis, Number(input.value)]));
		} else if (type === 'boolean') {
			const input = h('select', { ...props, onchange: () => { if (input.value !== '') update?.(get()); } },
				h('option', { value: '', disabled: true, text: 'Default' }), h('option', { value: 'yes', text: 'Yes' }), h('option', { value: 'no', text: 'No' }));
			input.value = value === undefined ? '' : value ? 'yes' : 'no';
			node.append(input);
			get = () => input.value === '' ? undefined : input.value === 'yes';
		} else if (type === 'nil' || !labels.has(type)) {
			node.append(h('span', { class: 'hint', text: labels.get(type) ?? type }));
			get = () => undefined;
		} else {
			const number = type === 'number';
			const input = h('input', { ...props, type: number ? 'number' : 'text', value, step: number ? 'any' : undefined,
				list: type === 'image' ? 'image-names' : undefined, maxlength: '10000', placeholder: type === 'image' ? 'Asset name' : 'Default',
				onchange: () => { if (get() !== undefined) update?.(get()); } });
			node.append(input);
			get = () => number ? (input.value === '' ? undefined : Number(input.value)) : input.value;
		}
		return { node, get };
	}

	function row(data, item, custom = false) {
		const { keyPath, type, index, value } = item;
		const label = custom ? labelOf(keyPath) : keyPath;
		const target = { id: data.id, revision: data.revision, index };
		const existing = index !== undefined;
		const remove = () => send({ ...target, type: 'removeRuntime' });
		const put = value => {
			if (type === 'color' && value.kind === 'default') {
				if (existing) remove();
				return;
			}
			send({ ...target, type: existing ? 'setRuntime' : 'addRuntime', spec: { keyPath, type, value } });
		};
		const { node } = control(type, label, value, put, data.id);
		const field = node.querySelector('input, select');
		if (field) field.id = `runtime-${custom ? keyPath : index}`;
		const action = custom ? 'Reset' : 'Remove';
		return h('div', { class: `field runtime-field ${type === 'color' ? 'color' : ''}`, 'data-field': keyPath },
			h('label', { for: field?.id, title: keyPath }, label, h('small', { text: labels.get(type) ?? type })), node,
			existing && h('button', { class: 'quiet runtime-remove', text: custom ? '↺' : '×', 'aria-label': `${action} ${keyPath}`, title: `${action} ${keyPath}`, onclick: remove }));
	}

	function custom(data) {
		if (!data.inspectables?.length) return;
		const current = new Map(data.runtime.map(item => [item.keyPath, item]));
		const rows = data.inspectables.map(({ name, type }) => {
			const item = current.get(name);
			if (item && item.type !== type) {
				return h('div', { class: 'field', 'data-field': name }, h('label', { text: labelOf(name) }),
					h('span', { class: 'hint', text: 'Resolve the type mismatch in Identity.' }));
			}
			return row(data, item ?? { keyPath: name, type }, true);
		});
		return h('div', { class: 'section' }, h('h3', { text: labelOf(data.customClass.split('.').pop()) }), ...rows);
	}

	function identity(data) {
		const key = h('input', { type: 'text', placeholder: 'Key path', 'aria-label': 'Key path', maxlength: '200' });
		const type = h('select', { 'aria-label': 'Attribute Type' }, ...[...labels].map(([value, text]) => h('option', { value, text })));
		const editor = h('div', { class: 'field runtime-new' });
		let input;
		function change() {
			input = control(type.value, 'Value', undefined, undefined, data.id);
			editor.hidden = type.value === 'nil';
			editor.replaceChildren(input.node);
		}
		type.onchange = change;
		change();
		const add = h('button', { text: 'Add', onclick: () => {
			if (!key.value.trim()) return key.focus();
			const value = input.get();
			if (type.value !== 'nil' && (value === undefined || value?.kind === 'default')) return input.node.querySelector('input, select')?.focus();
			send({ type: 'addRuntime', id: data.id, revision: data.revision, spec: { type: type.value, keyPath: key.value.trim(), value } });
		} });
		return h('div', { class: 'section' }, h('h3', { text: 'User Defined Runtime Attributes' }),
			...data.runtime.map(item => row(data, item)), h('div', { class: 'runtime-add' }, key, type, editor, add));
	}
	return { identity, custom };
};
