'use strict';
// The Target Settings page. It builds every element with createElement and textContent: a value from a project file is
// never parsed as HTML. Tabs follow the ARIA tabs pattern (arrow keys, Home, End); every control is a native element.
(function () {
	const vscode = acquireVsCodeApi();
	const TABS = [['general', 'General'], ['capabilities', 'Capabilities'], ['info', 'Info'], ['settings', 'Build Settings'], ['packages', 'Packages']];
	const MAX_ROWS = 400;
	const app = document.getElementById('app');
	const ui = { tab: 'general', config: undefined, search: '', state: undefined, identities: undefined, armed: undefined };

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
			} else if (name in element && (name === 'value' || typeof value !== 'string')) {
				element[name] = value;
			} else {
				element.setAttribute(name, value === true ? '' : value);
			}
		}
		for (const child of children.flat()) {
			if (child !== undefined && child !== null) {
				element.append(child instanceof Node ? child : document.createTextNode(String(child)));
			}
		}
		return element;
	}
	const send = message => vscode.postMessage(message);

	let counter = 0;
	const labelled = (text, control, hint) => {
		const id = `c${counter++}`;
		control.id = id;
		return h('div', { class: 'field' }, h('label', { for: id }, text), control, h('span', { class: 'hint' }, hint ?? ''));
	};

	function general(state) {
		const rows = state.fields.flatMap(field => {
			const hint = field.mixed ? `Differs per configuration: ${Object.entries(field.perConfiguration).map(([name, value]) => `${name} ${value || '(none)'}`).join(', ')}` : field.sources[state.configurations[0]] ? `Set in ${field.sources[state.configurations[0]]}` : 'Not set';
			let control;
			const commit = value => send({ type: 'setField', id: field.id, value });
			if (field.options) {
				control = h('select', { onchange: event => commit(event.target.value) },
					field.mixed || !field.options.some(option => option.value === field.value) ? h('option', { value: field.value, selected: true }, field.mixed ? 'Mixed' : field.value || '(not set)') : undefined,
					field.options.map(option => h('option', { value: option.value, selected: option.value === field.value && !field.mixed }, option.label)));
			} else {
				control = h('input', { type: 'text', value: field.value, placeholder: field.mixed ? 'Mixed' : '', autocomplete: 'off', spellcheck: false, onchange: event => commit(event.target.value.trim()) });
				if (field.id === 'team') {
					const list = h('datalist', { id: 'teams' }, state.teams.map(team => h('option', { value: team })));
					control.setAttribute('list', 'teams');
					return [labelled(field.label, control, hint), list];
				}
			}
			return labelled(field.label, control, hint);
		});
		const identities = h('div', null,
			h('button', { class: 'secondary', onclick: () => send({ type: 'listIdentities' }) }, 'Show Signing Identities'),
			ui.identities ? h('pre', { 'aria-label': 'Signing identities' }, ui.identities.length > 0 ? ui.identities.join('\n') : 'No code signing identities found.') : undefined);
		return [h('p', { class: 'hint' }, 'Changes are written to every configuration of this target. Source Control shows the change to project.pbxproj.'), ...rows, identities];
	}

	function capabilities(state) {
		const place = state.capabilityFiles;
		return [
			h('p', { class: 'hint' }, `Entitlements: ${place.entitlements ?? 'a new file is created when you turn on a capability'}. Info.plist: ${place.info ?? 'none, its keys are build settings'}.`),
			place.error ? h('p', { class: 'hint', role: 'alert' }, place.error) : undefined,
			...state.capabilities.map(cap => {
				const apply = (enabled, values) => send({ type: 'setCapability', id: cap.id, enabled, values });
				const box = h('input', { type: 'checkbox', checked: cap.enabled, id: `cap-${cap.id}`, onchange: event => apply(event.target.checked, cap.options ? [] : cap.values) });
				const values = cap.flag || !cap.enabled ? undefined : cap.options
					? h('div', { class: 'cap-values', role: 'group', 'aria-label': `${cap.label} modes` }, cap.options.map(option => h('label', null, h('input', { type: 'checkbox', checked: cap.values.includes(option), onchange: () => apply(true, cap.options.filter(name => (name === option ? !cap.values.includes(option) : cap.values.includes(name)))) }), ` ${option}`)))
					: h('div', { class: 'cap-values' }, h('textarea', { 'aria-label': `${cap.label} values, one per line`, spellcheck: false, value: cap.values.join('\n') }), h('button', { onclick: event => apply(true, event.target.parentElement.querySelector('textarea').value.split('\n').map(line => line.trim()).filter(Boolean)) }, 'Apply'), h('span', { class: 'hint' }, cap.expects ? `One per line: ${cap.expects}` : ''));
				return h('div', { class: 'cap' }, h('div', { class: 'cap-head' }, box, h('label', { for: `cap-${cap.id}` }, cap.label)), values);
			}),
		];
	}

	function info(state) {
		const key = h('input', { type: 'text', 'aria-label': 'Key', placeholder: 'Key', autocomplete: 'off', spellcheck: false });
		const value = h('input', { type: 'text', 'aria-label': 'Value', placeholder: 'Value', autocomplete: 'off' });
		return [
			h('p', { class: 'hint' }, state.info.mode === 'file' ? `Keys of ${state.info.file}. Only simple values are edited here.` : 'This target generates its Info.plist: these are INFOPLIST_KEY_ build settings.'),
			h('table', null, h('thead', null, h('tr', null, h('th', null, 'Key'), h('th', null, 'Value'), h('th', null, 'Actions'))),
				h('tbody', null, state.info.rows.map(row => h('tr', null, h('td', { class: 'key' }, row.key),
					h('td', null, row.editable ? h('input', { class: 'wide', type: 'text', 'aria-label': `Value of ${row.key}`, value: row.value, onchange: event => send({ type: 'setInfoKey', key: row.key, value: event.target.value }) }) : row.value),
					h('td', null, row.editable ? h('button', { class: 'secondary', 'aria-label': `Remove ${row.key}`, onclick: () => send({ type: 'removeInfoKey', key: row.key }) }, 'Remove') : undefined))))),
			h('div', { class: 'toolbar' }, key, value, h('button', { onclick: () => key.value.trim() && send({ type: 'setInfoKey', key: key.value.trim(), value: value.value }) }, 'Add Key')),
		];
	}

	function settings(state) {
		ui.config ??= state.configurations[0];
		if (!state.configurations.includes(ui.config)) {
			ui.config = state.configurations[0];
		}
		const needle = ui.search.trim().toLowerCase();
		const all = (state.settings[ui.config] ?? []).filter(row => needle === '' || row.key.toLowerCase().includes(needle) || row.value.toLowerCase().includes(needle));
		const shown = all.slice(0, MAX_ROWS);
		const search = h('input', { type: 'search', 'aria-label': 'Search build settings', placeholder: 'Search build settings', value: ui.search, oninput: event => { ui.search = event.target.value; renderBody(true); } });
		const addKey = h('input', { type: 'text', 'aria-label': 'New setting name', placeholder: 'SETTING_NAME', autocomplete: 'off', spellcheck: false });
		const addValue = h('input', { type: 'text', 'aria-label': 'New setting value', placeholder: 'Value', autocomplete: 'off' });
		const addLevel = h('select', { 'aria-label': 'Level' }, h('option', { value: 'target' }, 'Target'), h('option', { value: 'project' }, 'Project'));
		const addConfig = h('select', { 'aria-label': 'Configuration of the new setting' }, h('option', { value: '' }, 'All configurations'), state.configurations.map(name => h('option', { value: name }, name)));
		return [
			h('div', { class: 'toolbar' },
				h('select', { 'aria-label': 'Configuration', onchange: event => { ui.config = event.target.value; renderBody(); } }, state.configurations.map(name => h('option', { value: name, selected: name === ui.config }, name))),
				search,
				h('button', { class: 'secondary', onclick: () => send({ type: 'loadResolved', configuration: ui.config }) }, state.resolvedLoaded.includes(ui.config) ? 'Reload Resolved Values' : 'Load Resolved Values'),
				h('span', { class: 'hint' }, `${all.length} settings${all.length > shown.length ? `, first ${shown.length} shown` : ''}`)),
			h('table', null, h('thead', null, h('tr', null, h('th', null, 'Setting'), h('th', null, 'Value'), h('th', null, 'Comes from'), h('th', null, 'Actions'))),
				h('tbody', null, shown.map(row => h('tr', null,
					h('td', { class: 'key' }, row.key),
					h('td', null, row.level ? h('input', { class: 'wide', type: 'text', 'aria-label': `Value of ${row.key}`, value: row.value, onchange: event => send({ type: 'setBuildSetting', key: row.key, value: event.target.value, level: row.level, configuration: ui.config }) }) : row.value),
					h('td', null, h('span', { class: row.source === 'resolved' ? 'badge resolved' : 'badge' }, row.source === 'resolved' ? 'Xcode default or inherited' : row.source)),
					h('td', null, row.level ? h('button', { class: 'secondary', 'aria-label': `Remove ${row.key} from ${row.level}`, onclick: () => send({ type: 'unsetBuildSetting', key: row.key, level: row.level, configuration: ui.config }) }, 'Remove') : undefined))))),
			h('fieldset', null, h('legend', null, 'Add Setting'), h('div', { class: 'toolbar' }, addKey, addValue, addLevel, addConfig,
				h('button', { onclick: () => addKey.value.trim() && send({ type: 'setBuildSetting', key: addKey.value.trim(), value: addValue.value, level: addLevel.value, configuration: addConfig.value || null }) }, 'Add'))),
		];
	}

	function requirementControls(prefix) {
		const kind = h('select', { 'aria-label': `${prefix} requirement` }, [['from', 'Up to Next Major'], ['upToNextMinor', 'Up to Next Minor'], ['exact', 'Exact'], ['branch', 'Branch'], ['revision', 'Commit']].map(([value, label]) => h('option', { value }, label)));
		const value = h('input', { type: 'text', 'aria-label': `${prefix} version, branch or commit`, placeholder: '1.0.0', autocomplete: 'off', spellcheck: false });
		const read = () => {
			const text = value.value.trim();
			return kind.value === 'branch' ? { kind: 'branch', branch: text } : kind.value === 'revision' ? { kind: 'revision', revision: text } : { kind: kind.value, version: text };
		};
		return { kind, value, read };
	}

	function packages(state) {
		const url = h('input', { type: 'text', 'aria-label': 'Package URL or folder', placeholder: 'https://github.com/owner/repo.git or a folder with Package.swift', autocomplete: 'off', spellcheck: false });
		const products = h('input', { type: 'text', 'aria-label': 'Products to link, separated by commas', placeholder: 'Products, separated by commas', autocomplete: 'off', spellcheck: false });
		const add = requirementControls('New package');
		const targets = state.targets.map(name => ({ name, box: h('input', { type: 'checkbox', checked: name === state.target.name }) }));
		return [
			h('table', null, h('thead', null, h('tr', null, h('th', null, 'Package'), h('th', null, 'Requirement'), h('th', null, 'Products'), h('th', null, 'Actions'))),
				h('tbody', null, state.packages.filter(pkg => pkg.id).map(pkg => {
					const update = requirementControls(pkg.name);
					const key = pkg.location || pkg.name;
					return h('tr', null,
						h('td', null, h('div', null, pkg.name), h('div', { class: 'hint' }, pkg.location)),
						h('td', null, pkg.kind === 'local' ? 'Local' : pkg.requirement),
						h('td', null, pkg.products.map(product => `${product.name} (${product.targets.join(', ')})`).join('; ')),
						h('td', null,
							pkg.kind === 'remote' ? h('div', { class: 'toolbar' }, update.kind, update.value, h('button', { class: 'secondary', onclick: () => send({ type: 'updatePackage', package: key, requirement: update.read() }) }, 'Update')) : undefined,
							h('button', { class: ui.armed === key ? 'danger' : 'secondary', onclick: () => { if (ui.armed === key) { ui.armed = undefined; send({ type: 'removePackage', package: key }); } else { ui.armed = key; renderBody(true); } } }, ui.armed === key ? 'Click Again to Remove' : 'Remove')));
				}))),
			h('fieldset', null, h('legend', null, 'Add Package Dependency'),
				h('div', { class: 'toolbar' }, url),
				h('div', { class: 'toolbar' }, add.kind, add.value, products),
				h('div', { class: 'toolbar', role: 'group', 'aria-label': 'Targets to link' }, targets.map(entry => h('label', null, entry.box, ` ${entry.name}`))),
				h('p', { class: 'hint' }, 'The package is added to the project; resolving it downloads the sources, which Xcode or a build does. A folder path adds a local package and needs no requirement.'),
				h('button', { onclick: () => send({ type: 'addPackage', url: url.value.trim(), requirement: /^(\/|\.)/.test(url.value.trim()) ? undefined : add.read(), products: products.value.split(',').map(item => item.trim()).filter(Boolean), targets: targets.filter(entry => entry.box.checked).map(entry => entry.name) }) }, 'Add Package')),
		];
	}

	const BODY = { general, capabilities, info, settings, packages };
	let panel;

	function renderBody(keepFocus) {
		if (!ui.state || !panel) {
			return;
		}
		const active = document.activeElement;
		const focused = keepFocus && active?.getAttribute?.('aria-label') ? active.getAttribute('aria-label') : undefined;
		panel.replaceChildren(...BODY[ui.tab](ui.state).filter(Boolean));
		if (focused) {
			const next = [...panel.querySelectorAll('[aria-label]')].find(element => element.getAttribute('aria-label') === focused);
			next?.focus();
			if (next && 'setSelectionRange' in next && next.value) {
				next.setSelectionRange(next.value.length, next.value.length);
			}
		}
	}

	function build() {
		const title = h('h1', null, ui.state.target.name, h('span', { class: 'sub' }, ui.state.target.productType));
		const notice = h('div', { id: 'notice', role: 'status', hidden: true });
		const list = h('div', { role: 'tablist', 'aria-label': 'Target settings' });
		const buttons = TABS.map(([id, label]) => h('button', { role: 'tab', id: `tab-${id}`, 'aria-controls': 'panel', 'aria-selected': String(id === ui.tab), tabindex: id === ui.tab ? '0' : '-1', onclick: () => select(id) }, label));
		list.addEventListener('keydown', event => {
			const at = TABS.findIndex(([id]) => id === ui.tab);
			const to = { ArrowRight: (at + 1) % TABS.length, ArrowLeft: (at + TABS.length - 1) % TABS.length, Home: 0, End: TABS.length - 1 }[event.key];
			if (to !== undefined) {
				event.preventDefault();
				select(TABS[to][0]);
				buttons[to].focus();
			}
		});
		list.append(...buttons);
		panel = h('div', { role: 'tabpanel', id: 'panel', tabindex: '-1' });
		app.replaceChildren(h('header', null, title, list), notice, panel);
		function select(id) {
			ui.tab = id;
			buttons.forEach((button, index) => {
				button.setAttribute('aria-selected', String(TABS[index][0] === id));
				button.tabIndex = TABS[index][0] === id ? 0 : -1;
			});
			panel.setAttribute('aria-labelledby', `tab-${id}`);
			renderBody();
		}
		panel.setAttribute('aria-labelledby', `tab-${ui.tab}`);
	}

	window.addEventListener('message', event => {
		const message = event.data;
		if (message?.type === 'state') {
			const first = !ui.state;
			ui.state = message.state ?? message;
			if (first) {
				build();
			}
			renderBody(true);
		} else if (message?.type === 'identities') {
			ui.identities = Array.isArray(message.lines) ? message.lines.map(String) : [];
			renderBody();
		} else if (message?.type === 'notice' || message?.type === 'gone') {
			const notice = document.getElementById('notice') ?? app.appendChild(h('div', { id: 'notice', role: 'status' }));
			notice.textContent = String(message.text ?? message.message ?? '');
			notice.hidden = notice.textContent === '';
		}
	});
	send({ type: 'ready' });
})();
