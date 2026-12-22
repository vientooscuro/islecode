'use strict';
// Project values stay text. Every control sends a typed message for the target that owns this panel.
(function () {
	const vscode = acquireVsCodeApi();
	const TABS = [['general', 'General'], ['capabilities', 'Capabilities'], ['info', 'Info'], ['settings', 'Build Settings'], ['packages', 'Packages']];
	const MAX_ROWS = 400;
	const app = document.getElementById('app');
	const saved = vscode.getState?.() ?? {};
	const ui = {
		tab: TABS.some(([id]) => id === saved.tab) ? saved.tab : 'general',
		config: saved.config, search: saved.search ?? '', adding: saved.adding ?? {},
		limit: saved.limit ?? MAX_ROWS, sequence: saved.sequence ?? 0,
		state: undefined, identities: undefined, accounts: undefined, teams: undefined,
	};
	// A hidden panel releases its webview. Preserve its navigation and unsubmitted form entries only.
	const expanded = new Set(saved.expanded ?? []);
	const drafts = new Map(saved.drafts ?? []);
	const pending = new Map(saved.pending ?? []);
	function save() {
		const { tab, config, search, adding, limit, sequence } = ui;
		vscode.setState?.({ tab, config, search, adding, limit, sequence, expanded: [...expanded], drafts: [...drafts], pending: [...pending] });
	}
	function draft(id, control) {
		const prop = control.type === 'checkbox' ? 'checked' : 'value';
		const original = control[prop];
		if (drafts.has(id)) {
			control[prop] = drafts.get(id);
			if (control.selectedIndex === -1) control[prop] = original;
		}
		const remember = () => {
			// An edit starts a new draft version. A reply for the submitted version no longer owns it.
			pending.delete(id.split('/', 1)[0]);
			if (control[prop] === original) drafts.delete(id);
			else drafts.set(id, control[prop]);
			save();
		};
		control.addEventListener('input', remember);
		control.addEventListener('change', remember);
		return control;
	}
	function forget(prefix) {
		pending.delete(prefix);
		if (prefix === 'plist') ui.indexedParent = undefined;
		for (const id of drafts.keys()) if (id.startsWith(prefix + '/')) drafts.delete(id);
		delete ui.adding[prefix];
		save();
	}
	function submit(prefix, message) {
		const requestId = ++ui.sequence;
		pending.set(prefix, requestId);
		save();
		send({ ...message, requestId });
	}

	const glyphs = {
		general: 'M4 3h5v6H3V4a1 1 0 0 1 1-1ZM15 3h5a1 1 0 0 1 1 1v5h-6ZM3 15h6v6H4a1 1 0 0 1-1-1ZM15 15h6v5a1 1 0 0 1-1 1h-5Z',
		capabilities: 'M13 2 4 14h7l-1 8 10-13h-8Z',
		info: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM11 11h1v5m-1.5 0h3M12 8v-.4',
		settings: 'M3 5h8m4 0h6M3 12h2m4 0h12M3 19h11m4 0h3M15 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM9 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm9 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z',
		packages: 'M3 7l9-5 9 5v10l-9 5-9-5ZM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5',
		identity: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM11 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM5 16.5c.7-3.5 6.3-3.5 7 0M15 10h4m-4 4h3',
		signing: 'M12 2 4 5v6c0 5 3 8 8 11 5-3 8-6 8-11V5ZM9 12l2 2 4-5',
		deployment: 'M13 4h6a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6M4 7h6a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1ZM6.5 18.5h1',
		phone: 'M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm3 17h2',
		tablet: 'M6 2h12a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm4 17h4',
		mac: 'M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM2 13h20M12 17v4m-4 0h8',
		search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0ZM15.5 15.5 21 21',
		arrow: 'M5 12h14m-6-6 6 6-6 6',
		plus: 'M5 12h14M12 5v14',
		close: 'M6 6l12 12M6 18 18 6',
		check: 'M5 12.5l4.5 4.5L19 7.5',
		chevron: 'M8 10l4 4 4-4',
		trash: 'M3 6h18M9 6V3h6v3M6 6l1 14q0 1 1 1h8q1 0 1-1l1-14M10 10v7m4-7v7',
		reload: 'M20 5v5h-5M20 10a8 8 0 1 0-.8 6',
		keychain: 'M15 11a5 5 0 1 0-2-2L3 19v2h4v-3h3v-3h3Z M17 7h.2',
		push: 'M10 20a2 2 0 0 0 4 0M4 17c1-1 2-3 2-7a6 6 0 0 1 12 0c0 4 1 6 2 7ZM12 2v2',
		appGroups: 'M3 5h7v5H3ZM14 5h7v5h-7ZM3 14h7v5H3ZM14 14h7v5h-7Z',
		associatedDomains: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM3 12h18M12 3q-8 9 0 18 8-9 0-18Z',
		backgroundModes: 'M2 12h5l3-8 4 16 3-8h5',
		icloudKit: 'M6 18a4 4 0 0 1-.5-8 7 7 0 0 1 13.2 0 4 4 0 0 1-.7 8H6Z',
		icloudDocuments: 'M6 18a4 4 0 0 1-.5-8 7 7 0 0 1 13.2 0 4 4 0 0 1-.7 8h-2m-8 0H6m6 3V11m-3 3 3-3 3 3',
		folder: 'M2 6q0-2 2-2h5l2 2h9q2 0 2 2v10q0 2-2 2H4q-2 0-2-2ZM2 9h20',
		file: 'M6 2h8l5 5v15H5V2ZM13 2v6h6M8 12h8m-8 4h6',
	};
	function icon(name) {
		const ns = 'http://www.w3.org/2000/svg';
		const svg = document.createElementNS(ns, 'svg');
		const path = document.createElementNS(ns, 'path');
		path.setAttribute('d', Object.hasOwn(glyphs, name) ? glyphs[name] : glyphs.general);
		svg.setAttribute('class', 'icon');
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('aria-hidden', 'true');
		svg.append(path);
		return svg;
	}
	function h(tag, attributes, ...children) {
		const element = document.createElement(tag);
		for (const [name, value] of Object.entries(attributes ?? {})) {
			if (value === undefined) {
				continue;
			}
			if (name === 'class') {
				element.className = value;
			} else if (name.startsWith('on')) {
				element.addEventListener(name.slice(2), value);
			} else if (name === 'value' && (tag === 'textarea' || tag === 'input')) {
				element.defaultValue = value;
			} else if (name in element && (name === 'value' || typeof value !== 'string')) {
				element[name] = value;
			} else {
				element.setAttribute(name, value === true ? '' : value);
			}
		}
		for (const child of children.flat()) {
			if (child !== undefined && child !== null && child !== false) {
				element.append(child instanceof Node ? child : document.createTextNode(String(child)));
			}
		}
		return element;
	}
	const send = message => vscode.postMessage(message);

	const action = (label, glyph, onclick, cls = 'quiet') => h('button', { class: cls, title: label, 'aria-label': label, onclick }, icon(glyph));
	const heading = (name, glyph, ...actions) => h('div', { class: 'toolbar' }, h('h2', null, icon(glyph), name), actions);
	const settingLabel = source => source[0].toUpperCase() + source.slice(1);
	const jumpKey = (tab, key) => JSON.stringify([tab, key]);
	const marker = (tab, key) => ({ 'data-jump': jumpKey(tab, key) });
	const platform = { IPHONEOS: 'iOS', MACOSX: 'macOS', WATCHOS: 'watchOS', TVOS: 'tvOS', XROS: 'visionOS' };

	// Keep the key intact when copied, but allow breaks at word boundaries in narrow columns.
	function keyText(text) {
		const words = text.split(/(?=[A-Z][a-z])|(?<=[_./])/);
		return h('span', { class: 'key-text', title: text }, words.flatMap((word, i) => i ? [h('wbr'), word] : [word]));
	}

	const TEAM_ID = /^[A-Z0-9]{10}$/;
	const KINDS = { Individual: 'Individual', 'Company/Organization': 'Organization', 'In-House': 'Enterprise' };
	const TEAM_FILTER = 'Search or Enter a Team ID';
	const initials = name => (name.match(/[\p{L}\p{N}]+/gu) ?? ['?']).slice(0, 2).map(word => [...word][0].toUpperCase()).join('');
	const badge = team => h('span', { class: 'badge', 'aria-hidden': 'true' }, team?.name ? initials(team.name) : icon(team ? 'signing' : 'close'));
	const accountTeam = id => ui.accounts?.teams.find(team => team.id === id);

	function teamControl(field, props) {
		const team = field.value ? accountTeam(field.value) ?? { id: field.value } : undefined;
		const missing = team && !team.name && ui.accounts?.complete && ui.accounts.teams.length > 0;
		return h('button', { type: 'button', class: 'team', id: props.id, 'aria-label': field.label, role: 'combobox', 'aria-haspopup': 'dialog', 'aria-expanded': String(!!ui.teams),
			onclick: () => (ui.teams ? closeTeams(true) : openTeams()),
			onkeydown: event => {
				if (ui.teams || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
				event.preventDefault();
				openTeams();
			} },
			!field.mixed && badge(team),
			h('span', { class: 'team-name' }, field.mixed ? 'Mixed' : team ? team.name ?? team.id : 'None'),
			!field.mixed && team && h('span', { class: 'hint' }, team.name ? team.id : missing ? 'Not in your accounts' : ''),
			icon('chevron'));
	}

	// The list lives outside the page's body, so an answer that redraws the page keeps it open, with its search.
	function openTeams() {
		const input = h('input', { type: 'search', role: 'combobox', 'aria-label': TEAM_FILTER, 'aria-expanded': 'true', 'aria-autocomplete': 'list', 'aria-controls': 'team-list',
			autocomplete: 'off', spellcheck: false, placeholder: TEAM_FILTER });
		const list = h('div', { id: 'team-list', role: 'listbox', 'aria-label': 'Teams' });
		const status = h('span', { class: 'hint', role: 'status' });
		const add = h('button', { type: 'button', class: 'quiet', onclick: () => { closeTeams(true); send({ type: 'openAccounts' }); } }, icon('plus'), 'Add Account...');
		const popup = h('div', { id: 'teams', role: 'dialog', 'aria-label': 'Choose a Team' }, h('div', { class: 'search' }, icon('search'), input), list, h('div', { class: 'teams-foot' }, status, add));
		ui.teams = { popup, input, list, status, add, active: undefined };
		input.addEventListener('input', () => { ui.teams.active = undefined; drawTeams(); });
		popup.addEventListener('keydown', event => {
			const { key } = event;
			if (key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				closeTeams(true);
			} else if (event.target === input && ['ArrowDown', 'ArrowUp'].includes(key)) {
				event.preventDefault();
				moveTeam(key === 'ArrowDown' ? 1 : -1);
			} else if (event.target === input && key === 'Enter' && !event.isComposing) {
				event.preventDefault();
				list.querySelector('[aria-selected="true"]')?.click();
			}
		});
		// The window can lose the focus and get it back. Only another control closes the list.
		popup.addEventListener('focusout', event => {
			if (event.relatedTarget && !popup.contains(event.relatedTarget) && event.relatedTarget.id !== 'field-team') closeTeams();
		});
		document.body.append(popup);
		drawTeams();
		input.focus({ preventScroll: true });
	}

	function closeTeams(refocus) {
		if (!ui.teams) return;
		const { popup } = ui.teams;
		ui.teams = undefined;
		const anchor = document.getElementById('field-team');
		if (refocus) anchor?.focus({ preventScroll: true });
		anchor?.setAttribute('aria-expanded', 'false');
		popup.remove();
	}

	function moveTeam(step) {
		const rows = [...ui.teams.list.querySelectorAll('[role="option"]')];
		if (!rows.length) return;
		const at = rows.findIndex(row => row.dataset.value === ui.teams.active);
		markTeam(rows[at < 0 ? 0 : (at + step + rows.length) % rows.length].dataset.value);
	}

	function markTeam(value) {
		const { list, input } = ui.teams;
		ui.teams.active = value;
		for (const row of list.querySelectorAll('[role="option"]')) {
			const active = row.dataset.value === value;
			row.setAttribute('aria-selected', String(active));
			if (active) {
				input.setAttribute('aria-activedescendant', row.id);
				row.scrollIntoView({ block: 'nearest' });
			}
		}
	}

	function drawTeams() {
		const field = ui.state?.fields.find(entry => entry.id === 'team');
		const anchor = document.getElementById('field-team');
		if (!field || !anchor) return closeTeams();
		const { popup, input, list, status, add } = ui.teams;
		const teams = ui.accounts?.teams ?? [];
		const query = input.value.trim();
		const matches = team => `${team.name ?? ''}\n${team.id}`.toLowerCase().includes(query.toLowerCase());
		const known = new Set(teams.map(team => team.id));
		const named = [...new Set([field.value, ...Object.values(field.perConfiguration ?? {}), ...(ui.state.teams ?? [])])].filter(id => id && !known.has(id)).map(id => ({ id }));
		const typed = query.toUpperCase();
		const isNew = TEAM_ID.test(typed) && !known.has(typed) && !named.some(team => team.id === typed);
		const chosen = id => !field.mixed && field.value === id;
		let count = 0;
		const row = (id, team, name, detail) => h('div', { id: `team-option-${count++}`, role: 'option', 'data-value': id, 'aria-selected': 'false', 'aria-current': chosen(id) ? 'true' : undefined,
			onpointermove: () => { if (ui.teams.active !== id) markTeam(id); },
			// The search keeps the focus until the choice is made.
			onmousedown: event => event.preventDefault(),
			onclick: () => {
				closeTeams(true);
				if (!chosen(id)) send({ type: 'setField', id: 'team', value: id });
			} },
			badge(team), h('span', { class: 'team-text' }, h('span', { class: 'team-name' }, name), detail && h('span', { class: 'hint' }, detail)), chosen(id) && icon('check'));
		const group = (label, rows) => rows.length > 0 && h('div', { role: 'group', 'aria-label': label }, h('div', { class: 'team-group', 'aria-hidden': 'true' }, label), rows);
		const detail = team => [KINDS[team.kind], team.id].filter(Boolean).join('  ·  ');
		list.replaceChildren(...[
			group('Apple Accounts', teams.filter(matches).map(team => row(team.id, team, team.name, detail(team)))),
			group('In This Project', named.filter(matches).map(team => row(team.id, team, team.id, 'Only named by the project'))),
			isNew && group('Team ID', [row(typed, { id: typed }, `Use ${typed}`, 'A team outside your accounts')]),
			!query && row('', undefined, 'None', 'Leave the target without a team'),
		].filter(Boolean));
		if (!count) list.append(h('p', { class: 'hint' }, 'No team matches. A team ID has 10 letters and digits.'));
		add.hidden = !ui.accounts?.supported;
		status.textContent = !ui.accounts ? 'Asking Apple for your teams...' : !ui.accounts.complete ? 'Some accounts did not answer.' : ui.accounts.supported && !teams.length ? 'No signed-in account has a team.' : '';
		const rows = [...list.querySelectorAll('[role="option"]')];
		input.removeAttribute('aria-activedescendant');
		const wanted = [ui.teams.active, query ? undefined : field.value].find(value => rows.some(entry => entry.dataset.value === value));
		if (rows.length) markTeam(wanted ?? rows[0].dataset.value);
		placeTeams(popup, anchor);
	}

	function placeTeams(popup, anchor) {
		const box = anchor.getBoundingClientRect();
		const [below, above] = [innerHeight - box.bottom - 14, box.top - 14];
		const up = below < 260 && above > below;
		const width = Math.min(Math.max(box.width, 320), innerWidth - 16);
		popup.style.width = `${width}px`;
		popup.style.left = `${Math.max(8, Math.min(box.left, innerWidth - width - 8))}px`;
		popup.style.maxHeight = `${Math.min(420, Math.max(160, up ? above : below))}px`;
		popup.style.top = up ? '' : `${box.bottom + 6}px`;
		popup.style.bottom = up ? `${innerHeight - box.top + 6}px` : '';
		anchor.setAttribute('aria-expanded', 'true');
	}

	function generalField(state, field) {
		const cid = 'field-' + field.id;
		const sendValue = value => send({ type: 'setField', id: field.id, value });
		const focused = { 'aria-label': field.label, id: cid, spellcheck: false, autocomplete: 'off' };
		const inheritable = field.inherited !== undefined;
		const isGroup = field.options && !inheritable && !field.readOnly && (field.mixed || field.options.some(option => field.value === option.value));
		const family = { '1': 'phone', '2': 'tablet', '1,2': 'deployment' };
		const labelFor = value => field.options?.find(option => option.value === value)?.label ??
			(field.id === 'macCatalystInterface' && value ? 'Device Family ' + value : value);
		const hint = cid + '-hint';
		let control;
		if (field.readOnly) {
			control = h('select', { ...focused, disabled: true, 'aria-describedby': hint },
				h('option', null, field.mixed ? 'Mixed' : field.value || 'Unavailable'));
		} else if (inheritable) {
			const inherit = field.inherited && field.value && !field.mixed ? `Inherited (${labelFor(field.value)})` : 'Inherit';
			const custom = !field.inherited && !field.options.some(option => option.value === field.value);
			control = h('select', { ...focused, onchange: event => sendValue(event.target.value) },
				(field.mixed || custom) && h('option', { selected: true, disabled: true }, field.mixed ? 'Mixed' : labelFor(field.value) || 'Not Set'),
				h('option', { selected: !field.mixed && field.inherited, value: '' }, inherit),
				field.options.map(option => h('option', { selected: !field.mixed && !field.inherited && field.value === option.value, value: option.value }, option.label)));
		} else if (isGroup) {
			control = h('div', { class: 'choices', id: cid, role: 'radiogroup', 'aria-label': field.label },
				field.options.map(option => h('label', null,
					h('input', { type: 'radio', name: cid, id: cid + '-' + option.value, value: option.value, checked: !field.mixed && field.value === option.value,
						onchange: () => sendValue(option.value) }),
					field.id === 'devices' ? icon(family[option.value]) : undefined, option.label)));
		} else if (field.options) {
			control = h('select', { ...focused, onchange: event => sendValue(event.target.value) },
				h('option', { selected: true, disabled: true }, field.value || 'Not Set'),
				field.options.map(option => h('option', { value: option.value }, option.label)));
		} else if (field.id === 'team') {
			control = teamControl(field, focused);
		} else {
			control = h('input', { ...focused, type: 'text', value: field.value, placeholder: field.mixed ? 'Mixed' : 'Not set',
				onchange: event => sendValue(event.target.value.trim()) });
		}
		const config = field.sourceConfig ?? state.configurations.find(name => field.sources[name]);
		const source = field.sources[config];
		const mixed = field.mixed || state.configurations.some(name => field.sources[name] !== source);
		const os = field.id === 'deployment' && platform[field.key?.split('_')[0]];
		const key = field.sourceKey ?? field.key;
		const title = mixed ? 'View per-configuration values' : `Open ${key} in Build Settings`;
		const missing = field.readOnly ? 'Unavailable' : '(none)';
		const details = mixed ? state.configurations.map(name => `${name}  ${labelFor(field.perConfiguration[name]) || missing}`).join('   ·   ') : undefined;
		const origin = source && key ? h('button', { class: 'quiet origin', title, 'aria-label': title,
			onclick: () => jump({ tab: 'settings', key, config }) }, mixed ? 'Mixed' : settingLabel(source), icon('arrow')) : undefined;
		return h('div', { class: 'field', ...marker('general', field.id) },
			h(isGroup ? 'span' : 'label', { class: 'caption', for: isGroup ? undefined : cid, title: field.key }, field.label),
			h('div', { class: 'entry' }, os ? h('span', { class: 'platform' }, os) : undefined, field.id === 'macCatalyst' ? icon('mac') : undefined, control),
			origin, (details || field.readOnly) && h('span', { class: 'mixed hint', id: hint }, [details, field.readOnly].filter(Boolean).join('\n')),
			field.id === 'team' && ui.accounts?.complete === false && h('span', { class: 'mixed hint' }, 'Some Apple Accounts did not answer, so teams can be missing. Settings > Xcode > Apple Accounts shows which.'));
	}

	function general(state) {
		const groups = { Identity: [], Deployment: [], Signing: [] };
		for (const field of state.fields) {
			const group = ['team', 'profile', 'signingStyle'].includes(field.id) ? 'Signing'
				: ['deployment', 'devices', 'macCatalyst', 'macCatalystInterface'].includes(field.id) ? 'Deployment' : 'Identity';
			groups[group].push(generalField(state, field));
		}
		const names = new Intl.ListFormat('en').format(state.configurations);
		const scope = names && h('span', { class: 'hint' }, 'Applies to ', names);
		const signing = h('button', { class: 'quiet', onclick: () => send({ type: 'openSigning' }) }, 'Open Signing', icon('arrow'));
		const identities = h('div', { class: 'identity-actions' },
			h('button', { class: 'quiet', onclick: () => send({ type: 'listIdentities' }) }, icon('keychain'), 'Show Signing Identities'),
			ui.identities ? h('pre', { 'aria-label': 'Signing identities' }, ui.identities.length ? ui.identities.join('\n') : 'No code signing identities found.') : undefined);
		return Object.entries(groups).filter(([, rows]) => rows.length).map(([name, rows], index) =>
			h('section', { 'aria-label': name }, heading(name, name.toLowerCase(), index === 0 ? scope : undefined, name === 'Signing' ? signing : undefined),
				h('div', { class: 'sheet fields' }, rows, name === 'Signing' ? identities : undefined)));
	}

	function capabilities(state) {
		const place = state.capabilityFiles;
		const rows = state.capabilities.map(cap => {
			const apply = (enabled, values) => submit('cap-' + cap.id, { type: 'setCapability', id: cap.id, enabled, values });
			const unavailable = cap.file === 'info' && !place.info && !cap.enabled;
			const box = h('input', { class: 'switch', type: 'checkbox', role: 'switch', checked: cap.enabled, id: 'cap-' + cap.id, disabled: unavailable || !!place.error,
				onchange: event => apply(event.target.checked, cap.options ? [] : cap.values) });
			let values;
			if (cap.enabled && !cap.flag) {
				if (cap.options) {
					const checks = cap.options.map(option => h('label', null, h('input', { type: 'checkbox', id: 'mode-' + option, checked: cap.values.includes(option),
						onchange: event => apply(true, cap.options.filter(name => name === option ? event.target.checked : cap.values.includes(name))) }), option));
					values = h('div', { class: 'cap-values modes', role: 'group', 'aria-label': `${cap.label} modes` }, checks);
				} else {
					const input = draft(`cap-${cap.id}/values`, h('textarea', { 'aria-label': `${cap.label} values, one per line`, spellcheck: false, value: cap.values.join('\n') }));
					values = h('div', { class: 'cap-values' }, input,
						h('div', { class: 'row-actions' }, h('span', { class: 'hint' }, cap.expects ? `One per line: ${cap.expects}` : 'One per line'),
							h('button', { onclick: () => apply(true, input.value.split('\n').map(line => line.trim()).filter(Boolean)) }, 'Apply')));
				}
			}
			return h('div', { class: 'cap', ...marker('capabilities', cap.id), tabindex: '-1' }, h('div', { class: 'cap-head' },
				h('label', { for: 'cap-' + cap.id }, icon(cap.id), cap.label),
				unavailable ? h('span', { class: 'hint' }, 'Requires an Info.plist file') : undefined, box), values);
		});
		return [
			h('section', null, heading('Capabilities', 'capabilities', h('span', { class: 'hint' }, `${state.capabilities.filter(cap => cap.enabled).length} enabled`)),
				place.error && h('p', { role: 'alert' }, place.error), h('div', { class: 'sheet' }, rows)),
			h('section', null, heading('Files', 'folder'), h('div', { class: 'sheet' },
				h('div', { class: 'file-row' }, 'Entitlements', h('span', { class: 'muted' }, place.entitlements ?? 'Created when a capability needs it')),
				h('div', { class: 'file-row' }, 'Info.plist', h('span', { class: 'muted' }, place.info ?? 'Generated from Build Settings')))),
		];
	}

	const valueKinds = { string: 'String', bool: 'Boolean', integer: 'Integer', real: 'Real', dict: 'Dictionary', array: 'Array' };

	function plistControl(kind, value, label, commit) {
		const props = { 'aria-label': label, class: 'wide', onchange: commit && (event => commit(event.target.value)) };
		if (kind === 'bool') {
			return h('select', props, ...['false', 'true'].map(option =>
				h('option', { value: option, selected: option === value }, option === 'true' ? 'Yes' : 'No')));
		}
		if (kind === 'array' || kind === 'dict') return undefined;
		// Preserve 64-bit integers and numeric formatting. The host validates against the plist type.
		return h(kind === 'string' && value.includes('\n') ? 'textarea' : 'input',
			{ ...props, value, autocomplete: 'off', spellcheck: false, placeholder: valueKinds[kind] });
	}

	function fileInfo({ file, rows, error, revision }) {
		if (error) return [h('p', { role: 'alert' }, error)];
		const body = h('tbody');
		const pathId = path => JSON.stringify(path);
		const addRow = (parent, path, after, restoring = false) => {
			const location = pathId([file, ...path]);
			// A numeric path can refer to a different object after a reorder. Keep the comparison in
			// memory only. Restoring a released webview without that comparison also requires review.
			const indexed = path.some(Number.isInteger);
			const current = indexed ? JSON.stringify(parent) : undefined;
			if (ui.adding.plist !== location) {
				forget('plist');
				ui.indexedParent = current;
			}
			ui.adding.plist = location;
			save();
			const array = parent.kind === 'array';
			const index = parent.children.length;
			const key = array ? undefined : draft('plist/key', h('input', { placeholder: 'Key', 'aria-label': 'New key', class: 'wide', spellcheck: false }));
			const kind = draft('plist/kind', h('select', { 'aria-label': 'New item type' }, Object.entries(valueKinds).map(([value, label]) => h('option', { value }, label))));
			const cell = h('td');
			const update = () => {
				const input = plistControl(kind.value, '', 'New item value');
				cell.replaceChildren(input ? draft('plist/' + kind.value, input) : h('span', { class: 'hint' }, 'Empty'));
			};
			kind.addEventListener('change', update);
			update();
			const insert = () => {
				if (add.disabled) return confirm.focus();
				if (key && !key.value.trim()) {
					key.focus();
					key.setAttribute('aria-invalid', 'true');
					return;
				}
				const child = path.concat(array ? index : key.value.trim());
				expanded.add(pathId(path));
				submit('plist', { type: 'setInfoValue', revision, path: child, kind: kind.value, value: cell.firstChild.value ?? '', add: true });
			};
			const add = h('button', { 'aria-label': 'Insert Item', disabled: indexed && ui.indexedParent !== current, onclick: insert }, 'Add');
			const confirm = h('button', { class: 'secondary', 'aria-label': 'Confirm Destination', onclick: () => {
				ui.indexedParent = current;
				add.disabled = false;
				review.remove();
				add.focus();
			} }, 'Confirm Destination');
			const review = h('tr', { class: 'draft-review' }, h('td', { colspan: '4' },
				h('div', { class: 'toolbar' }, h('span', { role: 'alert' }, `Check ${path.join(' / ')} before adding this entry. The array item may have changed.`), confirm)));
			const cancel = () => { forget('plist'); review.remove(); insertRow.remove(); };
			const insertRow = h('tr', { class: 'draft' }, h('td', null, key ?? `Item ${index}`), h('td', null, kind), cell,
				h('td', null, h('div', { class: 'row-actions' }, add,
					h('button', { class: 'quiet', onclick: cancel }, 'Cancel'))));
			insertRow.addEventListener('keydown', event => {
				if (event.key === 'Escape') cancel();
				if (event.key === 'Enter' && event.target.tagName === 'INPUT' && !event.isComposing) insert();
			});
			body.querySelectorAll('.draft,.draft-review').forEach(row => row.remove());
			if (after) after.after(insertRow);
			else body.prepend(insertRow);
			if (add.disabled) insertRow.before(review);
			if (!restoring) (key ?? kind).focus();
		};

		function addRows(children, path) {
			for (const item of children) {
				const current = path.concat(item.key);
				const id = pathId(current);
				const name = current.join(' / ');
				const label = typeof item.key === 'number' ? `Item ${item.key}` : item.key;
				const open = expanded.has(id);
				const key = h('div', { class: 'plist-key' });
				key.style.paddingInlineStart = `${Math.min(12, path.length) * 16}px`;
				const row = h('tr', { ...marker('info', current), tabindex: '-1' });
				const actions = h('div', { class: 'row-actions' });
				let value;
				if (item.children) {
					const caption = `${open ? 'Collapse' : 'Expand'} ${name}`;
					key.append(h('button', { class: 'disclosure', 'aria-label': caption, 'aria-expanded': String(open),
						onclick: () => {
							if (open) expanded.delete(id);
							else expanded.add(id);
							save();
							renderBody(true);
							const target = `${open ? 'Expand' : 'Collapse'} ${name}`;
							panel.querySelector(`[aria-label="${CSS.escape(target)}"]`)?.focus({ preventScroll: true });
						} }, keyText(label)));
					const count = item.children.length;
					value = h('span', { class: 'hint' }, `${count} ${count === 1 ? 'item' : 'items'}`);
					if (item.editable) actions.append(action(`Add to ${name}`, 'plus', () => addRow(item, current, row)));
				} else {
					key.append(keyText(label));
					value = item.editable ? plistControl(item.kind, item.value, `Value of ${name}`,
						next => send({ type: 'setInfoValue', path: current, revision, kind: item.kind, value: next, add: false }))
						: h('span', { class: 'hint' }, item.value);
				}
				if (item.editable) {
					const remove = action(`Remove ${name}`, 'trash', () => {
						if (item.children?.length && !remove.classList.contains('danger')) {
							remove.className = 'danger';
							remove.textContent = 'Confirm';
							remove.setAttribute('aria-label', `Confirm removal of ${name}`);
							return;
						}
						send({ type: 'removeInfoValue', path: current, revision });
					}, 'quiet remove');
					actions.append(remove);
				}
				row.append(h('td', null, key), h('td', { class: 'hint' }, valueKinds[item.kind] ?? item.kind),
					h('td', null, value), h('td', null, actions));
				body.append(row);
				if (item.children && item.editable && ui.adding.plist === pathId([file, ...current])) addRow(item, current, row, true);
				if (item.children && open) addRows(item.children, current);
			}
		}
		addRows(rows, []);
		const root = { kind: 'dict', children: rows };
		if (ui.adding.plist === pathId([file])) addRow(root, [], null, true);
		return [
			heading(file, 'file', h('button', { onclick: () => addRow(root, []) }, icon('plus'), 'Add Key')),
			h('table', { class: 'plist', 'aria-label': 'Property List' }, columns(['Key', 'Type', 'Value', 'Actions']), body),
		];
	}

	function addButton(id, label, show) {
		return h('button', { 'aria-expanded': String(show), onclick: () => {
			ui.adding[id] = !show;
			save();
			renderBody(true);
			if (!show) panel.querySelector('.editor input')?.focus();
		} }, icon(show ? 'close' : 'plus'), show ? 'Close' : label);
	}

	function editor(id, submitButton, ...fields) {
		const cancel = h('button', { class: 'secondary', onclick: () => { forget(id); renderBody(true); } }, 'Cancel');
		return h('div', { class: 'sheet editor' }, h('div', { class: 'controls' }, fields, h('div', { class: 'row-actions' }, cancel, submitButton)));
	}

	function info(state) {
		if (state.info.mode === 'file') return fileInfo(state.info);
		const key = draft('info/key', h('input', { type: 'text', 'aria-label': 'Key', placeholder: 'Key', autocomplete: 'off', spellcheck: false }));
		const value = draft('info/value', h('input', { type: 'text', 'aria-label': 'Value', placeholder: 'Value', autocomplete: 'off' }));
		const add = h('button', { onclick: () => {
			if (!key.value.trim()) return key.focus();
			submit('info', { type: 'setInfoKey', key: key.value.trim(), value: value.value });
		} }, 'Add Key');
		const rows = state.info.rows.map(row => h('tr', { ...marker('info', [row.key]), tabindex: '-1' },
			h('td', { class: 'key' }, keyText(row.key)),
			h('td', null, row.editable ? h('input', { class: 'wide', type: 'text', 'aria-label': `Value of ${row.key}`, value: row.value,
				onchange: event => send({ type: 'setInfoKey', key: row.key, value: event.target.value }) }) : row.value),
			h('td', null, row.editable ? action(`Remove ${row.key}`, 'trash', () => send({ type: 'removeInfoKey', key: row.key }), 'quiet remove') : undefined)));
		return [
			heading('Info.plist', 'file', addButton('info', 'Add Key', ui.adding.info === true)),
			h('p', { class: 'hint intro' }, 'Xcode generates Info.plist from these INFOPLIST_KEY_ build settings.'),
			ui.adding.info && editor('info', add, key, value),
			rows.length ? h('table', null, columns(['Key', 'Value', 'Actions']), h('tbody', null, rows)) : h('p', { class: 'sheet empty' }, 'No custom Info.plist keys.'),
		];
	}

	function columns(labels) {
		return h('thead', null, h('tr', null, labels.map(label => h('th', { scope: 'col' }, label))));
	}

	function settings(state) {
		if (!state.configurations.includes(ui.config)) {
			ui.config = state.configurations[0];
			ui.limit = MAX_ROWS;
		}
		const addKey = draft('settings/name', h('input', { type: 'text', 'aria-label': 'New setting name', placeholder: 'SETTING_NAME', autocomplete: 'off', spellcheck: false }));
		const addValue = draft('settings/value', h('input', { type: 'text', 'aria-label': 'New setting value', placeholder: 'Value', autocomplete: 'off' }));
		const addLevel = draft('settings/level', h('select', { 'aria-label': 'Level' }, h('option', { value: 'target' }, 'Target'), h('option', { value: 'project' }, 'Project')));
		const selected = drafts.get('settings/config');
		const removed = selected && !state.configurations.includes(selected);
		const addConfig = draft('settings/config', h('select', { 'aria-label': 'Configuration of the new setting' },
			h('option', { value: '' }, 'All configurations'),
			removed && h('option', { value: selected, disabled: true }, `${selected} (unavailable)`),
			state.configurations.filter(Boolean).map(name => h('option', { value: name }, name))));
		const warning = h('p', { role: 'alert', class: 'hint' }, removed ? `${selected} is no longer available. Choose a configuration.` : 'Choose a configuration.');
		const available = () => addConfig.selectedOptions[0]?.disabled === false;
		const create = h('button', { onclick: () => {
			if (!available()) return addConfig.focus();
			if (!addKey.value.trim()) return addKey.focus();
			submit('settings', { type: 'setBuildSetting', key: addKey.value.trim(), value: addValue.value, level: addLevel.value, configuration: addConfig.value || null });
		} }, 'Add Setting');
		const validate = () => {
			create.disabled = !available();
			warning.hidden = !create.disabled;
			addConfig.setAttribute('aria-invalid', String(create.disabled));
		};
		addConfig.addEventListener('change', validate);
		validate();
		const rows = h('tbody');
		const count = h('span', { class: 'hint', role: 'status' });
		const more = h('button', { class: 'quiet more', onclick: () => {
			const first = ui.limit;
			ui.limit += MAX_ROWS;
			save();
			drawRows();
			rows.children[first]?.focus();
		} }, 'Show More Settings');
		function drawRows() {
			const { limit } = ui;
			const needle = ui.search.trim().toLowerCase();
			const all = (state.settings[ui.config] ?? []).filter(row => !needle || row.key.toLowerCase().includes(needle) || row.value.toLowerCase().includes(needle));
			const shown = all.slice(0, limit);
			count.textContent = `${all.length} ${all.length === 1 ? 'setting' : 'settings'}${all.length > limit ? ` · First ${limit} shown` : ''}`;
			more.hidden = all.length <= limit;
			rows.replaceChildren(...shown.map(row => {
				const source = row.source === 'resolved' ? 'Xcode default or inherited' : settingLabel(row.source);
				const input = row.level ? h('input', { class: 'wide', type: 'text', 'aria-label': `Value of ${row.key}`, value: row.value, spellcheck: false,
					onchange: event => send({ type: 'setBuildSetting', key: row.key, value: event.target.value, level: row.level, configuration: ui.config }) }) : row.value;
				const remove = row.level && action(`Remove ${row.key} from ${row.level}`, 'trash',
					() => send({ type: 'unsetBuildSetting', key: row.key, level: row.level, configuration: ui.config }), 'quiet remove');
				return h('tr', { ...marker('settings', row.key), tabindex: '-1' }, h('td', { class: 'key' }, keyText(row.key)),
					h('td', { class: 'value' }, input), h('td', { class: 'source' }, source), h('td', null, remove));
			}));
			if (!all.length) rows.append(h('tr', null, h('td', { colspan: '4', class: 'empty' }, needle ? 'No matching build settings.' : 'No build settings.')));
		}
		drawRows();
		const filter = h('input', { type: 'search', 'aria-label': 'Search build settings', placeholder: 'Filter Settings', value: ui.search, spellcheck: false,
			oninput: event => { ui.search = event.target.value; ui.limit = MAX_ROWS; panel.scrollTop = 0; drawRows(); save(); } });
		const config = h('select', { 'aria-label': 'Configuration', onchange: event => {
			ui.config = event.target.value;
			ui.limit = MAX_ROWS;
			save();
			renderBody(true);
			panel.scrollTop = 0;
		} }, state.configurations.map(name => h('option', { value: name, selected: name === ui.config }, name)));
		const resolve = h('button', { class: 'secondary', onclick: () => send({ type: 'loadResolved', configuration: ui.config }) },
			icon('reload'), state.resolvedLoaded.includes(ui.config) ? 'Reload Resolved Values' : 'Load Resolved Values');
		return [
			heading('Build Settings', 'settings', count, addButton('settings', 'Add Setting', ui.adding.settings === true)),
			ui.adding.settings && editor('settings', create, addKey, addValue, addLevel, addConfig, warning),
			h('div', { class: 'toolbar filters' }, config, h('div', { class: 'search' }, icon('search'), filter), resolve),
			h('table', null, columns(['Setting', 'Value', 'Source', 'Actions']), rows), more,
		];
	}

	function requirementControls(prefix, key) {
		const kinds = [['from', 'Up to Next Major'], ['upToNextMinor', 'Up to Next Minor'], ['exact', 'Exact'], ['branch', 'Branch'], ['revision', 'Commit']];
		const kind = draft(key + '/kind', h('select', { 'aria-label': `${prefix} requirement` }, kinds.map(([value, label]) => h('option', { value }, label))));
		const value = draft(key + '/version', h('input', { type: 'text', 'aria-label': `${prefix} version, branch or commit`, autocomplete: 'off', spellcheck: false }));
		const placeholder = () => { value.placeholder = kind.value === 'branch' ? 'Branch' : kind.value === 'revision' ? 'Commit' : '1.0.0'; };
		kind.addEventListener('change', placeholder);
		placeholder();
		const read = () => {
			const text = value.value.trim();
			return kind.value === 'branch' ? { kind: 'branch', branch: text } : kind.value === 'revision' ? { kind: 'revision', revision: text } : { kind: kind.value, version: text };
		};
		return { kind, value, read };
	}

	function packages(state) {
		const url = draft('package/url', h('input', { type: 'text', 'aria-label': 'Package URL or folder', placeholder: 'Package URL or folder with Package.swift', autocomplete: 'off', spellcheck: false }));
		const products = draft('package/products', h('input', { type: 'text', 'aria-label': 'Products to link, separated by commas', placeholder: 'Products, separated by commas', autocomplete: 'off', spellcheck: false }));
		const add = requirementControls('New package', 'package');
		const targets = state.targets.map(name => ({ name, box: draft('package/target/' + name, h('input', { type: 'checkbox', checked: name === state.target.name })) }));
		const local = () => /^(\/|\.)/.test(url.value.trim());
		const version = h('div', { class: 'pair', hidden: local() }, add.kind, add.value);
		url.addEventListener('input', () => { version.hidden = local(); });
		const create = h('button', { onclick: () => {
			if (!url.value.trim()) return url.focus();
			submit('package', { type: 'addPackage', url: url.value.trim(), requirement: local() ? undefined : add.read(),
				products: products.value.split(',').map(item => item.trim()).filter(Boolean), targets: targets.filter(entry => entry.box.checked).map(entry => entry.name) });
		} }, 'Add Package');
		const items = state.packages.filter(pkg => pkg.id).map(pkg => {
			const key = pkg.location || pkg.name;
			const id = 'update-' + pkg.id;
			const controls = requirementControls(pkg.name, id);
			const update = h('details', { class: 'update', open: !!(controls.value.value || drafts.has(id + '/kind')) },
				h('summary', null, 'Change Requirement'),
				h('div', { class: 'toolbar' }, controls.kind, controls.value, h('button', { class: 'secondary',
					onclick: () => submit(id, { type: 'updatePackage', package: key, requirement: controls.read() }) }, 'Update')));
			const remove = action(`Remove ${pkg.name}`, 'trash', () => {
				remove.hidden = true;
				confirm.hidden = false;
				confirm.querySelector('button').focus();
			}, 'quiet remove');
			const confirm = h('div', { class: 'row-actions', hidden: true },
				h('button', { class: 'quiet', onclick: () => { confirm.hidden = true; remove.hidden = false; remove.focus(); } }, 'Cancel'),
				h('button', { class: 'danger', onclick: () => send({ type: 'removePackage', package: key }) }, 'Confirm Removal'));
			return h('div', { class: 'package', ...marker('packages', pkg.id), tabindex: '-1' },
				h('div', { class: 'package-top' }, icon(pkg.kind === 'local' ? 'folder' : 'packages'), h('h3', null, pkg.name),
					h('span', { class: 'hint' }, pkg.kind === 'local' ? 'Local' : pkg.requirement), remove, confirm),
				h('p', { class: 'location' }, pkg.location),
				pkg.products.map(product => h('div', { class: 'product' }, h('span', null, product.name), icon('arrow'), product.targets.join(', '))),
				pkg.kind === 'remote' ? update : undefined);
		});
		return [
			heading('Package Dependencies', 'packages', addButton('package', 'Add Package', ui.adding.package === true)),
			ui.adding.package && editor('package', create, url, version, products,
				h('div', { class: 'targets', role: 'group', 'aria-label': 'Targets to link' }, h('strong', null, 'Link to'),
					targets.map(entry => h('label', null, entry.box, entry.name))),
				h('p', { class: 'hint' }, 'The next build downloads remote sources. Local folders need no version requirement.')),
			items.length ? h('div', { class: 'sheet' }, items) : h('p', { class: 'empty sheet' }, 'No package dependencies.'),
		];
	}

	const BODY = { general, capabilities, info, settings, packages };
	let panel, picker, selectTab;
	function renderBody(keepFocus) {
		if (!ui.state || !panel) return;
		const active = document.activeElement;
		const focused = keepFocus && panel.contains(active) ? active.getAttribute('aria-label') : undefined;
		const scrollTop = keepFocus ? panel.scrollTop : 0;
		const selection = focused && active.selectionStart != null ? [active.selectionStart, active.selectionEnd] : undefined;
		panel.replaceChildren(h('main', { class: 'frame ' + ui.tab }, ...BODY[ui.tab](ui.state)));
		panel.scrollTop = scrollTop;
		if (!keepFocus) return;
		const next = focused ? panel.querySelector(`[aria-label="${CSS.escape(focused)}"]`)
			: active.id ? panel.querySelector(`#${CSS.escape(active.id)}`) : null;
		next?.focus({ preventScroll: true });
		if (selection && next?.selectionStart != null) {
			if (active.value !== active.defaultValue && !active.readOnly) next.value = active.value;
			next.setSelectionRange(...selection);
		}
	}

	function jump({ tab, key, config }) {
		if (tab === 'settings') {
			ui.config = config;
			ui.search = key;
			ui.limit = MAX_ROWS;
		} else if (tab === 'info') {
			for (let i = 1; i < key.length; i++) expanded.add(JSON.stringify(key.slice(0, i)));
		}
		selectTab(tab);
		const row = panel.querySelector(`[data-jump="${CSS.escape(jumpKey(tab, key))}"]`);
		if (!row) return;
		const control = row.querySelector('input:checked') ?? row.querySelector('input:enabled, textarea:enabled, select:enabled, .team, .disclosure');
		(control ?? row).focus({ preventScroll: true });
		row.scrollIntoView({ block: 'center' });
	}

	// Search the snapshot already on screen; never resolve the project or read a profile for a search.
	function* index(state) {
		for (const field of state.fields) yield { tab: 'general', key: field.id, label: field.label, alias: field.key };
		for (const cap of state.capabilities ?? []) yield { tab: 'capabilities', key: cap.id, label: cap.label };
		function* properties(rows, parent) {
			for (const item of rows) {
				const key = parent.concat(item.key);
				yield { tab: 'info', key, label: key.join(' / ') };
				if (item.children) yield* properties(item.children, key);
			}
		}
		yield* properties(state.info?.rows ?? [], []);
		for (const pkg of state.packages ?? []) {
			if (pkg.id) yield { tab: 'packages', key: pkg.id, label: pkg.name };
		}
		for (const config of state.configurations) {
			for (const row of state.settings?.[config] ?? []) yield { tab: 'settings', key: row.key, label: row.key, config };
		}
	}

	function searchBox() {
		const input = h('input', { type: 'search', role: 'combobox', 'aria-label': 'Jump to Setting', 'aria-expanded': 'false',
			'aria-autocomplete': 'list', 'aria-controls': 'results', autocomplete: 'off', spellcheck: false, placeholder: 'Jump to Setting' });
		const list = h('div', { id: 'results', role: 'listbox', 'aria-label': 'Matching settings', hidden: true });
		const sections = new Map(TABS);
		let matches = [], selected = 0;
		function close() {
			list.hidden = true;
			input.setAttribute('aria-expanded', 'false');
			input.removeAttribute('aria-activedescendant');
		}
		function choose(match) {
			input.value = '';
			close();
			jump(match);
		}
		function highlight(at) {
			if (!matches.length) return;
			list.children[selected].setAttribute('aria-selected', 'false');
			selected = (at + matches.length) % matches.length;
			const item = list.children[selected];
			item.setAttribute('aria-selected', 'true');
			input.setAttribute('aria-activedescendant', item.id);
			item.scrollIntoView({ block: 'nearest' });
		}
		function search() {
			close();
			if (!input.value.trim()) return;
			const terms = input.value.toLowerCase().trim().split(/\s+/);
			matches = [];
			for (const entry of index(ui.state)) {
				const detail = [sections.get(entry.tab), entry.config].filter(Boolean).join(' · ');
				const text = [entry.label, entry.alias, detail].join(' ').toLowerCase();
				if (terms.every(term => text.includes(term))) matches.push({ ...entry, detail });
				if (matches.length === 20) break;
			}
			list.replaceChildren(...matches.map((match, i) => h('div', { role: 'option', id: 'result-' + i, 'aria-selected': 'false',
				onmousedown: event => event.preventDefault(), onclick: () => choose(match) },
				icon(match.tab), keyText(match.label), h('span', { class: 'hint' }, match.detail))));
			if (!matches.length) list.append(h('div', { class: 'empty', role: 'status' }, 'No matching settings.'));
			list.hidden = false;
			input.setAttribute('aria-expanded', 'true');
			selected = 0;
			highlight(0);
		}
		input.addEventListener('input', search);
		input.addEventListener('focus', search);
		input.addEventListener('blur', close);
		input.addEventListener('keydown', event => {
			if (list.hidden || event.isComposing) return;
			if (event.key === 'Escape') {
				close();
				input.value = '';
			} else if (event.key === 'Enter' && matches.length) choose(matches[selected]);
			else if (event.key === 'ArrowDown') highlight(selected + 1);
			else if (event.key === 'ArrowUp') highlight(selected - 1);
			else return;
			event.preventDefault();
		});
		return h('div', { class: 'jump search' }, icon('search'), input, list);
	}

	function targetTitle(state) {
		const name = state.target.name;
		const select = state.targets?.length > 1 && h('select', { 'aria-label': 'Target', onchange: event => {
			const target = event.target.value;
			event.target.value = name;
			if (target !== name) send({ type: 'switchTarget', target });
		} }, state.targets.map(target => h('option', { value: target, selected: target === name }, target)));
		return h('div', null,
			h('h1', null, h('span', { class: 'picker', title: name }, h('span', null, name), select)),
			h('div', { class: 'project' }, h('span', { class: 'kind' }, [state.target.productType, 'Target'].filter(Boolean).join(' ')),
				state.project && h('span', { class: 'file', title: state.project }, state.project)));
	}

	function build() {
		picker = h('div', { class: 'target' });
		const list = h('div', { role: 'tablist', 'aria-label': 'Target settings' });
		const buttons = TABS.map(([id, label]) => h('button', { role: 'tab', id: `tab-${id}`, 'aria-label': label, title: label,
			'aria-controls': 'panel', 'aria-selected': String(id === ui.tab), tabindex: id === ui.tab ? '0' : '-1',
			onclick: () => selectTab(id) }, icon(id), h('span', null, label)));
		list.addEventListener('keydown', event => {
			const at = TABS.findIndex(([id]) => id === ui.tab);
			const to = { ArrowRight: (at + 1) % TABS.length, ArrowLeft: (at + TABS.length - 1) % TABS.length, Home: 0, End: TABS.length - 1 }[event.key];
			if (to !== undefined) {
				event.preventDefault();
				selectTab(TABS[to][0]);
				buttons[to].focus();
			}
		});
		list.append(...buttons);
		panel = h('div', { class: 'content', role: 'tabpanel', id: 'panel', tabindex: '-1', 'aria-labelledby': `tab-${ui.tab}` });
		const header = h('header', null, h('div', { class: 'frame' }, h('div', { class: 'heading' }, picker, searchBox()), list));
		app.replaceChildren(header, h('div', { id: 'notice', role: 'status', class: 'frame', hidden: true }), panel);
		selectTab = id => {
			ui.tab = id;
			buttons.forEach((button, index) => {
				button.setAttribute('aria-selected', String(TABS[index][0] === id));
				button.tabIndex = TABS[index][0] === id ? 0 : -1;
			});
			panel.setAttribute('aria-labelledby', `tab-${id}`);
			renderBody();
			save();
		};
	}

	window.addEventListener('message', event => {
		const message = event.data;
		if (message?.type === 'state') {
			if (!ui.state) build();
			ui.state = message.state ?? message;
			picker.replaceChildren(targetTitle(ui.state));
			panel.inert = false;
			renderBody(true);
			if (ui.teams) drawTeams();
		} else if (message?.type === 'applied') {
			for (const [prefix, id] of pending) {
				if (id !== message.requestId) continue;
				forget(prefix);
				renderBody(true);
				break;
			}
		} else if (message?.type === 'accountTeams') {
			const { supported, teams, complete } = message;
			const accounts = { supported, teams, complete };
			// An open list keeps its place when nothing changed.
			if (JSON.stringify(accounts) === JSON.stringify(ui.accounts)) return;
			ui.accounts = accounts;
			renderBody(true);
			if (ui.teams) drawTeams();
		} else if (message?.type === 'identities') {
			ui.identities = Array.isArray(message.lines) ? message.lines.map(String) : [];
			renderBody(true);
		} else if (message?.type === 'notice' || message?.type === 'gone') {
			const notice = document.getElementById('notice') ?? app.appendChild(h('div', { id: 'notice', role: 'status' }));
			const text = String(message.text ?? message.message ?? '');
			notice.replaceChildren(h('span', null, text));
			if (message.type === 'gone' && panel) panel.inert = true;
			else notice.append(action('Dismiss', 'close', () => { notice.hidden = true; }));
			notice.hidden = !text;
		}
	});
	document.addEventListener('pointerdown', event => {
		if (ui.teams && !ui.teams.popup.contains(event.target) && !event.target.closest?.('#field-team')) closeTeams();
	});
	window.addEventListener('resize', () => { if (ui.teams) drawTeams(); });
	document.addEventListener('scroll', event => { if (ui.teams && !ui.teams.popup.contains(event.target)) closeTeams(true); }, true);
	// The user may come back from the Apple Accounts page.
	window.addEventListener('focus', () => { if (ui.state) send({ type: 'listTeams' }); });
	send({ type: 'ready' });
})();
