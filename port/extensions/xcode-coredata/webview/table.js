// The table view: a list of entities and, for the chosen one, its settings, attributes, relationships and the rest.
(function () {
	const { h, send, state } = CD;
	const ROW = 30;
	const WIDTHS = { name: 170, enum: 130, bool: 74, text: 150, int: 70, entity: 150, inverse: 150, cardinality: 110, class: 150, module: 150 };
	const SPECIALS = [['model', 'Model Settings'], ['requests', 'Fetch Requests'], ['configurations', 'Configurations'], ['composites', 'Composite Attributes']];

	const labelOf = field => field.label;
	const widthOf = field => WIDTHS[field.type] ?? 130;
	const columns = fields => `${fields.map(field => `${widthOf(field)}px`).join(' ')} 70px`;
	const filterText = { attribute: '', relationship: '' };

	/** A cell for `field` of one property. `ctx` is { kind, entity, composite, name, attrs, owner }. */
	function cell(ctx, field) {
		const { kind, attrs } = ctx;
		const id = `${kind}:${ctx.composite ?? ctx.entity}:${ctx.name}:${field.key}`;
		const base = { 'data-cell': id, 'aria-label': `${labelOf(field)} of ${ctx.name}` };
		const set = value => send({ type: 'set', kind, entity: ctx.entity, composite: ctx.composite, name: ctx.name, key: field.key, value });
		if (!CD.applies(field, attrs)) return h('div', { class: 'cell na', 'aria-hidden': 'true' });
		const value = CD.read(kind, field, attrs);
		switch (field.type) {
			case 'name': {
				const input = h('input', { ...base, type: 'text', value: ctx.name, spellcheck: 'false', readonly: ctx.composite !== undefined, title: ctx.composite !== undefined ? 'Rename a composite attribute in the text' : undefined });
				input.addEventListener('change', () => {
					if (input.value !== ctx.name) send({ type: 'rename', kind, entity: ctx.entity, name: ctx.name, to: input.value.trim() });
				});
				input.addEventListener('keydown', event => { if (event.key === 'Escape') { input.value = ctx.name; input.blur(); } });
				const issues = CD.issuesOf(ctx.entity, ctx.name);
				return h('div', { class: 'cell' }, input, issues.length ? h('span', { class: `issue ${issues.some(item => item.severity === 'error') ? 'error' : 'warning'}`, title: issues.map(item => item.text).join('\n'), role: 'img', 'aria-label': issues.map(item => item.text).join('. '), text: issues.some(item => item.severity === 'error') ? '!' : '?' }) : undefined);
			}
			case 'bool': {
				const box = h('input', { ...base, type: 'checkbox' });
				box.checked = value;
				box.addEventListener('change', () => set(box.checked));
				return h('div', { class: 'cell center' }, box);
			}
			case 'enum': {
				const select = h('select', base, ...field.values.map(option => h('option', { value: option, text: field.labels?.[option] ?? option })));
				select.value = value;
				select.addEventListener('change', () => set(select.value));
				return h('div', { class: 'cell' }, select);
			}
			case 'cardinality': {
				const select = h('select', base, h('option', { value: 'toOne', text: 'To One' }), h('option', { value: 'toMany', text: 'To Many' }));
				select.value = value;
				select.addEventListener('change', () => set(select.value));
				return h('div', { class: 'cell' }, select);
			}
			case 'entity': {
				const current = attrs[field.key] ?? '';
				const select = h('select', base, h('option', { value: '', text: '(None)' }), ...state.order.map(name => h('option', { value: name, text: name })));
				select.value = state.order.includes(current) ? current : '';
				select.addEventListener('change', () => set(select.value));
				return h('div', { class: 'cell' }, select);
			}
			case 'inverse': {
				const target = CD.entity(attrs.destinationEntity);
				const options = (target?.relationships ?? []).filter(item => item.attrs.destinationEntity === ctx.entity || ancestors(ctx.entity).includes(item.attrs.destinationEntity) || item.name === attrs.inverseName).map(item => item.name);
				const select = h('select', { ...base, disabled: !target }, h('option', { value: '', text: '(None)' }), ...options.map(name => h('option', { value: name, text: name })));
				select.value = options.includes(attrs.inverseName) ? attrs.inverseName : '';
				select.addEventListener('change', () => set(select.value));
				return h('div', { class: 'cell' }, select);
			}
			default: {
				const input = h('input', { ...base, type: 'text', value, spellcheck: 'false', inputmode: field.type === 'int' ? 'numeric' : undefined });
				input.addEventListener('change', () => set(input.value));
				input.addEventListener('keydown', event => { if (event.key === 'Escape') { input.value = value; input.blur(); } });
				return h('div', { class: 'cell' }, input);
			}
		}
	}

	// XML attributes no column shows: kept in the file, listed read-only.
	const HIDDEN = new Set(['syncable', 'inverseName', 'inverseEntity', 'minDateTimeInterval', 'maxDateTimeInterval', 'defaultDateTimeInterval', 'representedClassName']);
	function extraAttributes(kind, attrs) {
		const known = new Set(CD.fields(kind).map(field => field.key));
		return Object.entries(attrs).filter(([key]) => !known.has(key) && !HIDDEN.has(key)).map(([key, value]) => `${key}="${value}"`);
	}

	function ancestors(name) {
		const out = [];
		for (let parent = CD.entity(name)?.attrs.parentEntity; parent && out.length < 50 && !out.includes(parent); parent = CD.entity(parent)?.attrs.parentEntity) out.push(parent);
		return out;
	}

	function propertyTable({ kind, entityName, composite, items, title, extra }) {
		const fields = CD.fields(kind);
		const header = h('div', { class: 'row head', role: 'row' }, ...fields.map(field => h('div', { class: 'cell', role: 'columnheader', text: labelOf(field) })), h('div', { class: 'cell', role: 'columnheader', text: '' }));
		const template = columns(fields);
		header.style.gridTemplateColumns = template;
		let shown = items();
		const list = CD.virtualList({
			rowHeight: ROW, count: shown.length, label: title, header,
			render: index => {
				const item = shown[index];
				const ctx = { kind, entity: entityName, composite, name: item.name, attrs: item.attrs };
				const row = h('div', { class: 'row', role: 'row' }, ...fields.map(field => h('div', { role: 'gridcell', class: 'gc' }, cell(ctx, field))));
				row.style.gridTemplateColumns = template;
				row.append(h('div', { class: 'cell', role: 'gridcell' }, h('button', { class: 'icon', 'aria-label': `Delete ${kind} ${item.name}`, title: 'Delete', text: '\u00d7', onclick: () => send({ type: 'remove', kind, entity: entityName, composite, name: item.name }) })));
				const extras = extraAttributes(kind, item.attrs);
				if (item.unknown?.length || extras.length) row.title = `Kept as it is, not editable here: ${[...extras, ...(item.unknown ?? []).map(u => `<${u.name}>`)].join(', ')}`;
				return row;
			},
		});
		list.element.classList.add('table');
		return {
			element: list.element,
			update: () => {
				const needle = filterText[kind].toLowerCase();
				shown = items().filter(item => !needle || item.name.toLowerCase().includes(needle));
				list.element.style.height = `${Math.min(360, shown.length * ROW + 40)}px`;
				list.setCount(shown.length);
				list.refresh();
			},
			count: () => items().length,
			shown: () => shown.length,
			list,
			extra,
		};
	}

	function section(title, ...children) {
		return h('section', { class: 'section' }, h('h3', { text: title }), ...children);
	}

	function entityForm(name) {
		const entity = CD.entity(name);
		const fields = CD.fields('entity');
		const form = h('div', { class: 'form' });
		for (const field of fields) {
			const id = `entity-${field.key}`;
			let control;
			const set = value => send({ type: 'set', kind: 'entity', name, key: field.key, value });
			const attrs = entity.attrs;
			switch (field.type) {
				case 'name':
					control = h('input', { id, type: 'text', value: name, 'data-cell': id, spellcheck: 'false' });
					control.addEventListener('change', () => { if (control.value !== name) send({ type: 'rename', kind: 'entity', name, to: control.value.trim() }); });
					break;
				case 'class':
					control = h('input', { id, type: 'text', value: CD.classOf(attrs.representedClassName), 'data-cell': id, spellcheck: 'false' });
					control.addEventListener('change', () => set(control.value));
					break;
				case 'module':
					control = h('input', { id, type: 'text', value: CD.moduleOf(attrs.representedClassName), 'data-cell': id, placeholder: 'Global Namespace', spellcheck: 'false', title: 'Empty is the global namespace, a dot is the current product module' });
					control.addEventListener('change', () => set(control.value.trim()));
					break;
				case 'bool':
					control = h('input', { id, type: 'checkbox', 'data-cell': id });
					control.checked = CD.read('entity', field, attrs);
					control.addEventListener('change', () => set(control.checked));
					break;
				case 'enum':
					control = h('select', { id, 'data-cell': id }, ...field.values.map(option => h('option', { value: option, text: field.labels?.[option] ?? option })));
					control.value = CD.read('entity', field, attrs);
					control.addEventListener('change', () => set(control.value));
					break;
				case 'entity':
					control = h('select', { id, 'data-cell': id }, h('option', { value: '', text: '(None)' }), ...state.order.filter(other => other !== name).map(other => h('option', { value: other, text: other })));
					control.value = attrs.parentEntity ?? '';
					control.addEventListener('change', () => set(control.value));
					break;
				default:
					control = h('input', { id, type: 'text', value: attrs[field.key] ?? '', 'data-cell': id, spellcheck: 'false' });
					control.addEventListener('change', () => set(control.value));
			}
			form.append(h('div', { class: 'field' }, h('label', { for: id, text: field.label }), control));
		}
		const extras = extraAttributes('entity', entity.attrs);
		if (extras.length) form.append(h('p', { class: 'dim extra', text: `Other attributes, kept as they are: ${extras.join(', ')}` }));
		return form;
	}

	function addForm(kind, entityName, composite) {
		const name = h('input', { type: 'text', 'aria-label': `New ${kind} name`, placeholder: kind === 'attribute' ? 'New Attribute' : 'New Relationship', spellcheck: 'false' });
		const type = h('select', { 'aria-label': 'Attribute type' }, ...state.schema.attributeTypes.filter(option => option !== 'Undefined').map(option => h('option', { value: option, text: option })));
		type.value = 'String';
		const destination = h('select', { 'aria-label': 'Destination entity' }, ...state.order.map(option => h('option', { value: option, text: option })));
		const inverse = h('input', { type: 'text', 'aria-label': 'Inverse relationship name', placeholder: 'Inverse (Optional)', spellcheck: 'false' });
		const submit = () => {
			if (!name.value.trim()) return;
			if (kind === 'attribute') send({ type: 'add', kind, entity: composite === undefined ? entityName : undefined, composite, name: name.value.trim(), attrType: type.value });
			else send({ type: 'add', kind, entity: entityName, name: name.value.trim(), destination: destination.value, inverse: inverse.value.trim() });
			name.value = '';
			inverse.value = '';
		};
		name.addEventListener('keydown', event => { if (event.key === 'Enter') submit(); });
		return h('div', { class: 'add' }, name, kind === 'attribute' ? type : destination, ...(kind === 'attribute' ? [] : [inverse]), h('button', { text: kind === 'attribute' ? 'Add Attribute' : 'Add Relationship', onclick: submit }));
	}

	function filterBox(kind, onChange) {
		const input = h('input', { type: 'search', class: 'filter', 'aria-label': `Filter ${kind}s`, placeholder: 'Filter', value: filterText[kind] });
		input.addEventListener('input', () => { filterText[kind] = input.value; onChange(); });
		return input;
	}

	function userInfoEditor(target) {
		const rows = target.entries.slice();
		const box = h('div', { class: 'info' });
		const commit = () => send({ type: 'setUserInfo', target: target.ref, entries: rows.filter(([key]) => key !== '') });
		rows.forEach((row, index) => {
			const key = h('input', { type: 'text', value: row[0], 'aria-label': 'User info key', spellcheck: 'false' });
			const value = h('input', { type: 'text', value: row[1], 'aria-label': 'User info value', spellcheck: 'false' });
			key.addEventListener('change', () => { row[0] = key.value; commit(); });
			value.addEventListener('change', () => { row[1] = value.value; commit(); });
			box.append(h('div', { class: 'pair' }, key, value, h('button', { class: 'icon', 'aria-label': `Delete user info ${row[0]}`, text: '\u00d7', onclick: () => { rows.splice(index, 1); commit(); } })));
		});
		const key = h('input', { type: 'text', placeholder: 'Key', 'aria-label': 'New user info key', spellcheck: 'false' });
		const value = h('input', { type: 'text', placeholder: 'Value', 'aria-label': 'New user info value', spellcheck: 'false' });
		const add = () => { if (key.value) { rows.push([key.value, value.value]); commit(); } };
		value.addEventListener('keydown', event => { if (event.key === 'Enter') add(); });
		box.append(h('div', { class: 'pair' }, key, value, h('button', { text: 'Add', onclick: add })));
		return box;
	}

	function constraintsEditor(entity) {
		const groups = entity.constraints.map(group => group.slice());
		const box = h('div', { class: 'info' });
		const commit = () => send({ type: 'setConstraints', entity: entity.name, groups: groups.filter(group => group.length > 0) });
		groups.forEach((group, index) => {
			const input = h('input', { type: 'text', value: group.join(', '), 'aria-label': `Uniqueness constraint ${index + 1}, property names separated by commas`, spellcheck: 'false' });
			input.addEventListener('change', () => { groups[index] = input.value.split(',').map(part => part.trim()).filter(Boolean); commit(); });
			box.append(h('div', { class: 'pair' }, input, h('button', { class: 'icon', 'aria-label': `Delete constraint ${index + 1}`, text: '\u00d7', onclick: () => { groups.splice(index, 1); commit(); } })));
		});
		const input = h('input', { type: 'text', placeholder: 'Properties, separated by commas', 'aria-label': 'New uniqueness constraint', spellcheck: 'false' });
		const add = () => { const parts = input.value.split(',').map(part => part.trim()).filter(Boolean); if (parts.length) { groups.push(parts); commit(); } };
		input.addEventListener('keydown', event => { if (event.key === 'Enter') add(); });
		box.append(h('div', { class: 'pair' }, input, h('button', { text: 'Add', onclick: add })));
		return box;
	}

	function indexesEditor(entity) {
		const indexes = entity.indexes.map(index => ({ name: index.name, elements: index.elements.map(element => ({ ...element })) }));
		const names = [...entity.attributes, ...entity.relationships].map(item => item.name);
		const box = h('div', { class: 'info' });
		const commit = () => send({ type: 'setIndexes', entity: entity.name, indexes });
		indexes.forEach((index, at) => {
			const list = h('div', { class: 'index' }, h('div', { class: 'pair' }, h('span', { class: 'strong', text: index.name }), h('button', { class: 'icon', 'aria-label': `Delete index ${index.name}`, text: '\u00d7', onclick: () => { indexes.splice(at, 1); commit(); } })));
			index.elements.forEach((element, position) => {
				const property = h('select', { 'aria-label': `Property ${position + 1} of ${index.name}` }, ...names.map(name => h('option', { value: name, text: name })));
				property.value = element.property;
				const order = h('select', { 'aria-label': 'Order' }, h('option', { value: 'ascending', text: 'Ascending' }), h('option', { value: 'descending', text: 'Descending' }));
				order.value = element.order;
				property.addEventListener('change', () => { element.property = property.value; commit(); });
				order.addEventListener('change', () => { element.order = order.value; commit(); });
				list.append(h('div', { class: 'pair' }, property, order, h('button', { class: 'icon', 'aria-label': 'Remove property from index', text: '\u00d7', onclick: () => { index.elements.splice(position, 1); if (index.elements.length === 0) indexes.splice(at, 1); commit(); } })));
			});
			list.append(h('button', { class: 'secondary', text: 'Add Property', onclick: () => { if (names.length) { index.elements.push({ property: names[0], type: 'Binary', order: 'ascending' }); commit(); } } }));
			box.append(list);
		});
		const name = h('input', { type: 'text', placeholder: 'New Index Name', 'aria-label': 'New fetch index name', spellcheck: 'false' });
		const add = () => { if (name.value.trim() && names.length) { indexes.push({ name: name.value.trim(), elements: [{ property: names[0], type: 'Binary', order: 'ascending' }] }); commit(); } };
		name.addEventListener('keydown', event => { if (event.key === 'Enter') add(); });
		box.append(h('div', { class: 'pair' }, name, h('button', { text: 'Add Index', onclick: add })));
		return box;
	}

	function fetchedTable(entity) {
		const box = h('div', { class: 'info' });
		for (const item of entity.fetchedProperties) {
			const ctx = { kind: 'fetchedProperty', entity: entity.name, name: item.name, attrs: { ...item.attrs, entity: item.request.entity, predicateString: item.request.predicateString } };
			const fields = CD.fields('fetchedProperty');
			box.append(h('div', { class: 'pair fp' }, ...fields.map(field => cell(ctx, field)), h('button', { class: 'icon', 'aria-label': `Delete fetched property ${item.name}`, text: '\u00d7', onclick: () => send({ type: 'remove', kind: 'fetchedProperty', entity: entity.name, name: item.name }) })));
		}
		const name = h('input', { type: 'text', placeholder: 'New Fetched Property', 'aria-label': 'New fetched property name', spellcheck: 'false' });
		const destination = h('select', { 'aria-label': 'Fetched property destination' }, ...state.order.map(option => h('option', { value: option, text: option })));
		const add = () => { if (name.value.trim()) send({ type: 'add', kind: 'fetchedProperty', entity: entity.name, name: name.value.trim(), destination: destination.value }); };
		box.append(h('div', { class: 'pair' }, name, destination, h('button', { text: 'Add', onclick: add })));
		return box;
	}

	function unknownList(entity) {
		if (!entity.unknown.length && !entity.attributes.some(item => item.unknown.length)) return undefined;
		const lines = [...entity.unknown.map(item => item.name), ...entity.attributes.flatMap(item => item.unknown.map(u => `${item.name}: ${u.name}`))];
		return section('Other Content', h('p', { class: 'dim', text: 'Kept as it is, shown read-only:' }), h('ul', {}, ...lines.map(line => h('li', { text: line }))));
	}

	/** The detail of one entity: built once per selection, `update` follows the data. */
	function entityDetail(name) {
		const root = h('div', { class: 'detail', role: 'region', 'aria-label': `Entity ${name}` });
		const head = h('h2', { text: name });
		const form = h('div', { class: 'form-wrap' });
		const attributes = propertyTable({ kind: 'attribute', entityName: name, items: () => CD.entity(name).attributes, title: 'Attributes' });
		const relationships = propertyTable({ kind: 'relationship', entityName: name, items: () => CD.entity(name).relationships, title: 'Relationships' });
		const attributeFilter = filterBox('attribute', () => attributes.update());
		const relationshipFilter = filterBox('relationship', () => relationships.update());
		const attrCount = h('span', { class: 'dim' });
		const relCount = h('span', { class: 'dim' });
		const others = h('div', { class: 'others' });
		root.append(head, form,
			section('Attributes', h('div', { class: 'bar' }, addForm('attribute', name), attributeFilter, attrCount), attributes.element),
			section('Relationships', h('div', { class: 'bar' }, addForm('relationship', name), relationshipFilter, relCount), relationships.element), others);
		const api = {
			element: root,
			update() {
				const entity = CD.entity(name);
				if (!entity) return false;
				head.textContent = `${name}${entity.attrs.parentEntity ? ` : ${entity.attrs.parentEntity}` : ''}${entity.attrs.isAbstract === 'YES' ? ' (Abstract)' : ''}`;
				if (!form.contains(document.activeElement)) form.replaceChildren(entityForm(name));
				attributes.update();
				relationships.update();
				attrCount.textContent = `${attributes.shown()} of ${attributes.count()}`;
				relCount.textContent = `${relationships.shown()} of ${relationships.count()}`;
				if (!others.contains(document.activeElement)) {
					others.replaceChildren(
						section('Fetched Properties', fetchedTable(entity)),
						section('Fetch Indexes', indexesEditor(entity)),
						section('Uniqueness Constraints', constraintsEditor(entity)),
						section('User Info', userInfoEditor({ ref: { kind: 'entity', entity: name }, entries: entity.userInfo })),
						...(unknownList(entity) ? [unknownList(entity)] : []),
					);
				}
				return true;
			},
			reveal(property) {
				const index = CD.entity(name).attributes.findIndex(item => item.name === property);
				if (index >= 0) attributes.list.scrollTo(index);
				else {
					const at = CD.entity(name).relationships.findIndex(item => item.name === property);
					if (at >= 0) relationships.list.scrollTo(at);
				}
			},
		};
		return api;
	}

	function modelDetail() {
		const root = h('div', { class: 'detail' }, h('h2', { text: 'Model Settings' }));
		const form = h('div', { class: 'form' });
		for (const field of CD.fields('model')) {
			const id = `model-${field.key}`;
			const attrs = state.meta.attrs;
			let control;
			if (field.type === 'bool') {
				control = h('input', { id, type: 'checkbox', 'data-cell': id, disabled: field.readOnly });
				control.checked = (attrs[field.key] ?? 'NO') === 'YES';
				control.addEventListener('change', () => send({ type: 'set', kind: 'model', key: field.key, value: control.checked }));
			} else if (field.type === 'enum') {
				control = h('select', { id, 'data-cell': id }, ...field.values.map(option => h('option', { value: option, text: option })));
				control.value = attrs[field.key] ?? field.def;
				control.addEventListener('change', () => send({ type: 'set', kind: 'model', key: field.key, value: control.value }));
			} else {
				control = h('input', { id, type: 'text', value: attrs[field.key] ?? '', 'data-cell': id, readonly: field.readOnly, spellcheck: 'false' });
				if (!field.readOnly) control.addEventListener('change', () => send({ type: 'set', kind: 'model', key: field.key, value: control.value }));
			}
			form.append(h('div', { class: 'field' }, h('label', { for: id, text: field.label }), control));
		}
		root.append(form, h('p', { class: 'dim', text: 'CloudKit and SwiftData switches mark the model for those stores; Validate Model reports what each one rejects.' }));
		if (state.meta.unknown.length) root.append(section('Other Content', h('ul', {}, ...state.meta.unknown.map(item => h('li', { text: item.name })))));
		return root;
	}

	function requestsDetail() {
		const root = h('div', { class: 'detail' }, h('h2', { text: 'Fetch Requests' }));
		const fields = CD.fields('fetchRequest');
		for (const request of state.meta.fetchRequests) {
			const card = h('div', { class: 'card' }, h('div', { class: 'pair' }, h('span', { class: 'strong', text: request.name }), h('button', { class: 'icon', 'aria-label': `Delete fetch request ${request.name}`, text: '\u00d7', onclick: () => send({ type: 'removeFetchRequest', name: request.name }) })));
			const form = h('div', { class: 'form' });
			for (const field of fields.filter(item => item.key !== 'name')) {
				const id = `request-${request.name}-${field.key}`;
				const value = request.attrs[field.key] ?? '';
				const set = next => send({ type: 'set', kind: 'fetchRequest', name: request.name, key: field.key, value: next });
				let control;
				if (field.type === 'entity') {
					control = h('select', { id, 'data-cell': id }, h('option', { value: '', text: '(None)' }), ...state.order.map(option => h('option', { value: option, text: option })));
					control.value = value;
				} else if (field.type === 'tri') {
					control = h('select', { id, 'data-cell': id }, h('option', { value: '', text: 'Default' }), h('option', { value: 'YES', text: 'Yes' }), h('option', { value: 'NO', text: 'No' }));
					control.value = value;
				} else control = h('input', { id, type: 'text', value, 'data-cell': id, spellcheck: 'false' });
				control.addEventListener('change', () => set(control.value));
				form.append(h('div', { class: 'field' }, h('label', { for: id, text: field.label }), control));
			}
			card.append(form);
			root.append(card);
		}
		const name = h('input', { type: 'text', placeholder: 'New Fetch Request', 'aria-label': 'New fetch request name', spellcheck: 'false' });
		const entity = h('select', { 'aria-label': 'Fetch request entity' }, ...state.order.map(option => h('option', { value: option, text: option })));
		const add = () => { if (name.value.trim() && entity.value) send({ type: 'addFetchRequest', name: name.value.trim(), entity: entity.value }); };
		name.addEventListener('keydown', event => { if (event.key === 'Enter') add(); });
		root.append(h('div', { class: 'pair' }, name, entity, h('button', { text: 'Add Fetch Request', onclick: add })));
		return root;
	}

	function configurationsDetail() {
		const root = h('div', { class: 'detail' }, h('h2', { text: 'Configurations' }), h('p', { class: 'dim', text: 'A configuration lists the entities one persistent store holds. Entities in no configuration belong to Default.' }));
		const configurations = state.meta.configurations.map(item => ({ name: item.name, members: item.members.slice() }));
		const commit = () => send({ type: 'setConfigurations', configurations });
		configurations.forEach((configuration, index) => {
			const members = h('div', { class: 'members', role: 'group', 'aria-label': `Entities of ${configuration.name}` });
			for (const entity of state.order) {
				const box = h('input', { type: 'checkbox', 'aria-label': `${entity} in ${configuration.name}` });
				box.checked = configuration.members.includes(entity);
				box.addEventListener('change', () => { configuration.members = box.checked ? [...configuration.members, entity] : configuration.members.filter(item => item !== entity); commit(); });
				members.append(h('label', { class: 'check' }, box, h('span', { text: entity })));
			}
			root.append(h('div', { class: 'card' }, h('div', { class: 'pair' }, h('span', { class: 'strong', text: configuration.name }), h('button', { class: 'icon', 'aria-label': `Delete configuration ${configuration.name}`, text: '\u00d7', onclick: () => { configurations.splice(index, 1); commit(); } })), members));
		});
		const name = h('input', { type: 'text', placeholder: 'New Configuration', 'aria-label': 'New configuration name', spellcheck: 'false' });
		const add = () => { if (name.value.trim()) { configurations.push({ name: name.value.trim(), members: [] }); commit(); } };
		name.addEventListener('keydown', event => { if (event.key === 'Enter') add(); });
		root.append(h('div', { class: 'pair' }, name, h('button', { text: 'Add Configuration', onclick: add })));
		return root;
	}

	function compositesDetail() {
		const root = h('div', { class: 'detail' }, h('h2', { text: 'Composite Attributes' }), h('p', { class: 'dim', text: 'A composite type groups attributes. An attribute of type Composite names one in its Composite column.' }));
		for (const composite of state.meta.composites) {
			const table = propertyTable({ kind: 'attribute', composite: composite.name, items: () => state.meta.composites.find(item => item.name === composite.name)?.attributes ?? [], title: `Attributes of ${composite.name}` });
			root.append(h('div', { class: 'card' }, h('div', { class: 'pair' }, h('span', { class: 'strong', text: composite.name }), h('button', { class: 'icon', 'aria-label': `Delete composite ${composite.name}`, text: '\u00d7', onclick: () => send({ type: 'removeComposite', name: composite.name }) })), addForm('attribute', undefined, composite.name), table.element));
			requestAnimationFrame(() => table.update());
		}
		const name = h('input', { type: 'text', placeholder: 'New Composite', 'aria-label': 'New composite name', spellcheck: 'false' });
		const add = () => { if (name.value.trim()) send({ type: 'addComposite', name: name.value.trim() }); };
		name.addEventListener('keydown', event => { if (event.key === 'Enter') add(); });
		root.append(h('div', { class: 'pair' }, name, h('button', { text: 'Add Composite', onclick: add })));
		return root;
	}

	// ---- the sidebar and the pane ----
	const view = { root: undefined, side: undefined, pane: undefined, list: undefined, detail: undefined, detailKey: undefined, filter: '' };
	const items = () => {
		const needle = view.filter.toLowerCase();
		return [...SPECIALS.map(([id, label]) => ({ type: 'special', id, label })), ...state.order.filter(name => !needle || name.toLowerCase().includes(needle)).map(name => ({ type: 'entity', id: name, label: name }))];
	};
	const isSelected = item => state.selected?.type === item.type && state.selected.id === item.id;
	let shown = [];

	function select(item) {
		state.selected = { type: item.type, id: item.id };
		CD.persist?.();
		view.list.refresh();
		renderPane();
	}

	function renderRow(index) {
		const item = shown[index];
		const count = item.type === 'entity' ? CD.issuesOf(item.id).length : 0;
		const row = h('div', { class: `side-row${isSelected(item) ? ' selected' : ''}${item.type === 'special' ? ' special' : ''}`, role: 'option', 'aria-selected': isSelected(item), tabindex: isSelected(item) ? 0 : -1, 'data-cell': `side:${item.type}:${item.id}` },
			h('span', { class: 'side-label', text: item.label }), count ? h('span', { class: 'side-count', text: String(count), title: `${count} message${count === 1 ? '' : 's'} from momc` }) : undefined);
		row.addEventListener('click', () => select(item));
		row.addEventListener('keydown', event => {
			if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(item); }
			else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				const next = shown[index + (event.key === 'ArrowDown' ? 1 : -1)];
				if (next) { select(next); view.list.scrollTo(shown.indexOf(next)); requestAnimationFrame(() => view.list.element.querySelector('.selected')?.focus()); }
			}
		});
		return row;
	}

	function renderPane() {
		const selected = state.selected;
		const key = selected ? `${selected.type}:${selected.id}` : undefined;
		if (!selected || (selected.type === 'entity' && !CD.entity(selected.id))) {
			view.pane.replaceChildren(h('p', { class: 'empty', text: state.order.length ? 'Choose an entity.' : 'The model has no entities yet. Add one with the button above.' }));
			view.detail = undefined;
			view.detailKey = undefined;
			return;
		}
		if (selected.type === 'entity') {
			if (view.detailKey !== key) {
				view.detail = entityDetail(selected.id);
				view.detailKey = key;
				view.pane.replaceChildren(view.detail.element);
			}
			view.detail.update();
			return;
		}
		view.detail = undefined;
		view.detailKey = key;
		const builders = { model: modelDetail, requests: requestsDetail, configurations: configurationsDetail, composites: compositesDetail };
		const focus = document.activeElement?.dataset?.cell;
		view.pane.replaceChildren(builders[selected.id]());
		if (focus) view.pane.querySelector(`[data-cell="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
	}

	CD.table = {
		build(container) {
			const addName = h('input', { type: 'text', 'aria-label': 'New entity name', placeholder: 'New Entity', spellcheck: 'false' });
			const addEntity = () => {
				if (!addName.value.trim()) return;
				send({ type: 'add', kind: 'entity', name: addName.value.trim() });
				state.selected = { type: 'entity', id: addName.value.trim() };
				addName.value = '';
			};
			addName.addEventListener('keydown', event => { if (event.key === 'Enter') addEntity(); });
			const filter = h('input', { type: 'search', class: 'filter', 'aria-label': 'Filter entities', placeholder: 'Filter Entities' });
			filter.addEventListener('input', () => { view.filter = filter.value; CD.table.update(); });
			view.list = CD.virtualList({ rowHeight: 28, count: 0, label: 'Entities', render: renderRow });
			view.list.element.setAttribute('role', 'listbox');
			view.list.element.classList.add('side-list');
			view.side = h('nav', { class: 'side', 'aria-label': 'Entities' }, h('div', { class: 'side-tools' }, filter, h('div', { class: 'pair' }, addName, h('button', { text: 'Add', onclick: addEntity }))), view.list.element);
			view.pane = h('div', { class: 'pane' });
			view.root = h('div', { class: 'table-view' }, view.side, view.pane);
			container.append(view.root);
		},
		update(options = {}) {
			if (!view.root || !CD.loaded()) return;
			shown = items();
			if (state.selected?.type === 'entity' && !CD.entity(state.selected.id)) state.selected = state.order.length ? { type: 'entity', id: state.order[0] } : { type: 'special', id: 'model' };
			if (!state.selected) state.selected = state.order.length ? { type: 'entity', id: state.order[0] } : { type: 'special', id: 'model' };
			view.list.setCount(shown.length);
			view.list.refresh();
			if (options.sidebarOnly) return;
			renderPane();
		},
		show(on) { view.root.hidden = !on; },
		reveal(entity, property) {
			state.selected = { type: 'entity', id: entity };
			CD.table.update();
			view.detail?.reveal(property);
			const at = shown.findIndex(item => item.type === 'entity' && item.id === entity);
			if (at >= 0) view.list.scrollTo(at);
		},
		select,
	};
})();
