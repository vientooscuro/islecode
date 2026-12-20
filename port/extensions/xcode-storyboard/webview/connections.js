'use strict';

globalThis.StoryboardConnections = function connections({ h, send, state, choose }) {
	const title = value => value.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/^./, s => s.toUpperCase());
	const option = (value, label) => h('option', { value, text: label ?? title(value) });
	const section = (text, ...items) => h('div', { class: 'section' }, h('h3', { text }), ...items.flat());
	const field = (label, control) => h('div', { class: 'field' }, h('label', { for: control.id, text: label }), h('div', { class: 'value' }, control));

	function connect(data) {
		const { owner, action, events, responder } = data.connections;
		if ((!owner && !responder) || (!action && data.kind !== 'view' && data.kind !== 'item')) return;
		const kind = h('select', { id: 'link-mode' }, owner && option('outlet'), owner && option('collection', 'Outlet Collection'), action && option('action'));
		const mode = h('select', { id: 'link-source' }, owner && option('new', 'Create Member'), owner && option('existing', 'Connect Existing'),
			responder && option('responder', 'First Responder'));
		const event = h('select', { id: 'link-event' }, ...events.map(value => option(value)));
		const eventRow = field('Event', event);
		const name = h('input', { id: 'link-name', type: 'text', maxlength: 64, spellcheck: 'false', autocomplete: 'off' });
		const nameRow = field('Name', name);
		const help = h('div', { class: 'hint' });
		const button = h('button', { class: 'primary', text: 'Connect', onclick: () => {
			if (!name.value.trim()) return name.focus();
			const message = { type: 'connect', kind: kind.value === 'action' ? 'action' : 'outlet', source: data.id, controller: mode.value === 'responder' ? responder : owner, name: name.value.trim() };
			if (mode.value !== 'new') message.existing = true;
			if (kind.value === 'collection') message.collection = true;
			if (kind.value === 'action' && event.value) message.event = event.value;
			send(message);
		} });
		function update() {
			const first = mode.value === 'responder';
			const existing = mode.value !== 'new';
			if (first) kind.value = 'action';
			kind.disabled = first;
			const selector = existing && kind.value === 'action';
			nameRow.querySelector('label').textContent = selector ? 'Selector' : 'Name';
			name.maxLength = selector ? 700 : 64;
			name.placeholder = selector ? 'save:' : kind.value === 'action' ? 'save' : 'titleLabel';
			eventRow.hidden = kind.value !== 'action' || !events.length;
			help.textContent = first ? 'Send the action through the responder chain at runtime.' : existing ? 'Use a member already declared in the class. Only this document will change.'
				: 'Add a declaration to the Swift or Objective-C class and connect it in one edit.';
		}
		kind.onchange = mode.onchange = update;
		name.onkeydown = event => { if (event.key === 'Enter') button.click(); };
		update();
		return section('Connect to Code', field('Source', mode), field('Connection', kind), eventRow, nameRow, help, h('div', { class: 'link-end' }, button));
	}

	function newSegue(data) {
		if (state.meta.kind !== 'storyboard' || state.meta.launchScreen || data.tag === 'viewControllerPlaceholder' || (data.kind !== 'controller' && data.kind !== 'view' && data.tag !== 'barButtonItem')) return;
		const targets = [...state.scenes.values()].flatMap(scene => scene.objects
			.filter(o => o.kind === 'controller' && o.id !== data.connections.owner)
			.map(o => option(o.id, scene.title)));
		if (!targets.length) return;
		const to = h('select', { id: 'segue-to' }, ...targets);
		if (targets.some(option => option.value === state.linkTarget)) to.value = state.linkTarget;
		const kind = h('select', { id: 'segue-kind' }, option('show'), option('showDetail'), option('presentation', 'Present Modally'),
			data.connections.popover && option('popover', 'Present as Popover'));
		const { roles = [], choices = [] } = data.connections.relationships ?? {};
		const containment = () => roles.some(role => role.value === kind.value);
		if (choices.length) {
			kind.append(h('optgroup', { label: 'Relationship' }, ...roles.map(role => option(role.value, role.label))));
			kind.onchange = () => {
				const selected = to.value;
				const items = containment() ? choices.map(item => option(item.value, item.label)) : targets;
				to.replaceChildren(...items);
				if (items.some(item => item.value === selected)) to.value = selected;
			};
		}
		const identifier = h('input', { id: 'segue-id', type: 'text', placeholder: 'Optional', maxlength: 80 });
		const add = h('button', { text: 'Add Segue', onclick: () => {
			const relationship = containment() && kind.value !== 'embed' ? kind.value : undefined;
			send({ type: 'addSegue', revision: data.revision, from: data.id, to: to.value,
				kind: relationship ? 'relationship' : kind.value, relationship, identifier: identifier.value.trim() || undefined });
		} });
		return section('New Segue', field('Kind', kind), field('Destination', to), field('Identifier', identifier), h('div', { class: 'link-end' }, add));
	}

	function edit(data, link) {
		const controls = [];
		for (const property of data.connections.fields ?? []) {
			const commit = value => send({ type: 'setConnection', id: link.id, field: property.id, value, revision: data.revision });
			const props = { id: `link-${link.id}-${property.id}` };
			let input;
			if (property.type === 'bool') {
				input = h('input', { ...props, type: 'checkbox', checked: property.value, onchange: () => commit(input.checked) });
			} else if (property.type === 'enum') {
				const options = property.choices?.map(item => option(item.value, item.label)) ?? property.values.map(value => option(value));
				const optional = ['modalPresentationStyle', 'modalTransitionStyle'].includes(property.commitKey ?? property.id);
				if (optional) options.unshift(option('', 'Default'));
				if (!property.values.includes(property.value) && (property.value || !optional)) {
					options.unshift(h('option', { value: property.value ?? '', disabled: true, text: property.value || 'Select…' }));
				}
				input = h('select', { ...props, onchange: () => commit(input.value) }, ...options);
				input.value = property.value ?? '';
			} else {
				input = h('input', { ...props, type: 'text', value: property.value, maxlength: 700, spellcheck: 'false', onchange: () => commit(input.value) });
			}
			controls.push(field(property.label, input));
			if (property.id === 'previewAndCommit' && property.value) {
				controls.push(h('div', { class: 'hint', text: 'Preview uses the Commit destination and identifier.' }));
			}
		}
		if (!controls.length) controls.push(h('div', { class: 'hint', text: 'No editable properties for this connection.' }));
		const other = link.fromId ?? link.destination;
		const reveal = other && !link.broken && data.connections.fields?.some(f => f.choices?.some(item => item.value === link.destination)) &&
			!link.constraint && h('button', { class: 'quiet', text: link.fromId ? 'Show Source' : 'Show Destination', onclick: () => choose(other) });
		const remove = h('button', { class: 'danger', text: 'Remove', 'aria-label': `Remove ${link.label}`,
			onclick: () => send({ type: 'removeConnection', id: link.id, revision: data.revision }) });
		return h('div', { class: 'link-fields' }, ...controls, h('div', { class: 'link-end' }, reveal, remove));
	}

	function list(data, direction) {
		const incoming = direction === 'incoming';
		const items = data.connections[direction];
		if (!items.length) return h('div', { class: 'hint', text: incoming ? 'Nothing refers to this object.' : 'No outlets, actions or segues.' });
		return items.map(link => {
			const open = link.id && link.id === data.connections.selected;
			const summary = incoming ? `${link.property ?? link.selector ?? (link.relationship && title(link.relationship)) ?? link.kind} ← ${link.from}` : link.label + (link.broken ? ' (missing)' : '');
			const button = h('button', { class: 'link-summary', disabled: !link.id, 'aria-expanded': String(Boolean(open)),
				onclick: () => send({ type: 'select', id: data.id, connection: open ? undefined : link.id }) },
				h('span', { class: 'link-label', text: summary, title: summary }));
			return h('div', { class: 'connection' + (link.broken ? ' broken' : ''), 'data-id': link.id }, button, open && edit(data, link));
		});
	}

	return data => {
		const parts = [
			section('Outgoing', list(data, 'outgoing')),
			section('Referencing', list(data, 'incoming')),
		];
		if (!state.meta.launchScreen) {
			parts.push(connect(data), newSegue(data));
			if (data.connections.owner) parts.push(h('div', { class: 'link-end' },
				h('button', { class: 'quiet', text: 'Go to Class', onclick: () => send({ type: 'gotoCode', id: data.connections.owner }) })));
		}
		return parts;
	};
};
