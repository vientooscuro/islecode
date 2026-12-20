'use strict';
// This panel only displays the selected target. Profile and keychain reads are explicit actions;
// links carry keys from the extension's own list, never a URL from the project.
(function () {
	const vscode = acquireVsCodeApi();
	const app = document.getElementById('app');
	const send = message => vscode.postMessage(message);
	let state, identities;
	let differencesOnly = vscode.getState?.()?.differencesOnly === true;
	const busy = new Set();

	function el(tag, props, ...children) {
		const node = document.createElement(tag);
		for (const [key, value] of Object.entries(props ?? {})) {
			if (value === undefined || value === false) continue;
			if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
			else node.setAttribute(key, value === true ? '' : value);
		}
		for (const child of children.flat()) {
			if (child !== undefined && child !== null && child !== false) node.append(child);
		}
		return node;
	}

	const glyphs = {
		settings: 'M3 5h8m4 0h6M3 12h2m4 0h12M3 19h11m4 0h3M15 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM9 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm9 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z',
		signing: 'M12 2 4 5v6c0 5 3 8 8 11 5-3 8-6 8-11V5ZM9 12l2 2 4-5',
		filter: 'M2 6h20M5 12h14M9 18h6',
		search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0ZM15.5 15.5 21 21',
		keychain: 'M15 11a5 5 0 1 0-2-2L3 19v2h4v-3h3v-3h3Z M17 7h.2',
		profile: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM11 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM5 16.5c.7-3.5 6.3-3.5 7 0M15 10h4m-4 4h3',
		cloud: 'M6 18a4 4 0 0 1-.5-8 7 7 0 0 1 13.2 0 4 4 0 0 1-.7 8h-2m-8 0H6m6 3V11m-3 3 3-3 3 3',
		warning: 'M10.5 4a1.7 1.7 0 0 1 3 0l8 14a1.7 1.7 0 0 1-1.5 2.5H4a1.7 1.7 0 0 1-1.5-2.5ZM12 9v4m0 4v-.25',
		link: 'M14 3h7v7M21 3 10 14M10 5H5q-2 0-2 2v12q0 2 2 2h12q2 0 2-2v-5',
	};
	function icon(name) {
		const ns = 'http://www.w3.org/2000/svg';
		const svg = document.createElementNS(ns, 'svg');
		const path = document.createElementNS(ns, 'path');
		path.setAttribute('d', glyphs[name]);
		svg.setAttribute('class', 'icon');
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('aria-hidden', 'true');
		svg.append(path);
		return svg;
	}
	const heading = (name, glyph, ...actions) => el('div', { class: 'toolbar' }, el('h2', null, icon(glyph), name), actions);
	const text = value => Array.isArray(value) ? value.join(', ') : value === undefined ? 'none' : String(value);
	const warning = label => el('p', { class: 'warning' }, icon('warning'), label);

	function header() {
		const { target, targets, project } = state;
		const select = targets?.length > 1 && el('select', { 'aria-label': 'Target', onchange: event => {
			const next = event.target.value;
			event.target.value = target;
			if (next !== target) send({ type: 'switchTarget', target: next });
		} }, targets.map(name => el('option', { selected: name === target, value: name }, name)));
		const title = el('div', { class: 'target' }, el('div', null,
			el('h1', null, el('span', { class: 'picker', title: target }, el('span', null, target), select)),
			el('div', { class: 'project' }, el('span', { class: 'kind' }, 'Signing'), project && el('span', { class: 'file', title: project }, project))));
		const settings = el('button', { class: 'secondary', onclick: () => send({ type: 'openSettings' }) }, icon('settings'), 'Target Settings');
		return el('header', null, el('div', { class: 'frame heading' }, title, settings));
	}

	// Keep configurations aligned by property. A wide project or narrow window stacks labeled values under each row.
	function comparison(label, columns, properties, filter = false) {
		const rows = [];
		for (const [name, read, color] of properties) {
			const values = columns.map(read);
			const different = new Set(values).size > 1;
			if (filter && !different) continue;
			rows.push(el('tr', { class: different ? 'different' : undefined }, el('th', { scope: 'row' }, name),
				values.map((value, i) => {
					const unset = value === '' || value === undefined;
					const cls = unset ? 'muted' : color?.(columns[i]);
					return el('td', { class: cls, 'data-label': columns[i].name }, unset ? 'Not set' : String(value));
				})));
		}
		if (!rows.length) return el('p', { class: 'empty sheet', role: 'status' }, 'Signing settings match across configurations.');
		return el('table', { class: columns.length > 3 ? 'comparison stacked' : 'comparison', 'aria-label': label },
			el('thead', null, el('tr', null, el('th', { scope: 'col' }, label), columns.map(column => el('th', { scope: 'col' }, column.name)))),
			el('tbody', null, rows));
	}

	function configurations() {
		const configs = state.configurations;
		if (!configs.length) return el('p', { class: 'empty sheet' }, 'No signing configurations in this target.');
		const rows = [
			['Platform', config => config.platform],
			['Team', config => config.team],
			['Signing Style', config => config.style],
			['Bundle Identifier', config => config.bundleId],
		];
		if (configs.some(config => config.style === 'Manual')) rows.push(['Profile Specifier', config => config.style === 'Manual' ? config.specifier : 'Automatic']);
		rows.push(['Signing Identity', config => config.identity], ['Entitlements File', config => config.entitlementsFile]);
		if (configs.some(config => !config.signingAllowed)) rows.push(['Code Signing Allowed', config => config.signingAllowed ? 'Yes' : 'No']);
		const filter = configs.length > 1 && el('button', { id: 'filter', class: 'secondary', 'aria-pressed': String(differencesOnly), onclick: () => {
			differencesOnly = !differencesOnly;
			vscode.setState?.({ differencesOnly });
			render();
		} }, icon('filter'), 'Differences Only');
		return el('section', { class: 'configurations' }, heading('Signing Configurations', 'signing', filter),
			comparison('Setting', configs, rows, differencesOnly && configs.length > 1),
			configs.filter(config => config.entitlementsError).map(config => warning(`${config.name}: ${config.entitlementsError}`)));
	}

	function request(type, label, pending, glyph) {
		const loading = busy.has(type);
		return el('button', { id: type, class: type === 'readProfiles' ? 'primary' : 'secondary',
			'aria-busy': String(loading), disabled: loading, onclick: () => {
				busy.add(type);
				render();
				send({ type });
			} }, glyph && icon(glyph), loading ? pending : label);
	}

	function resources() {
		const items = [
			['profile', 'Local Profiles', 'Check installed profiles against the target and its entitlements.',
				request('readProfiles', state.profiles ? 'Read Profiles Again' : 'Read Profiles', 'Reading Profiles…', 'search')],
			['keychain', 'Signing Identities', 'List valid code signing identities in your keychain.',
				request('listIdentities', 'List Signing Identities', 'Reading Identities…')],
			['cloud', 'Provisioning Updates', 'Request a profile through Xcode for this target.',
				el('button', { class: 'secondary', onclick: () => send({ type: 'update' }) }, 'Create or Update Provisioning Profile…')],
		];
		return el('section', null, heading('Signing Resources', 'profile'),
			el('div', { class: 'sheet resources' }, items.map(([glyph, title, hint, button]) =>
				el('div', null, el('div', { class: 'resource' }, icon(glyph), el('div', null, el('h3', null, title), el('p', { class: 'hint' }, hint)), button),
					glyph === 'keychain' && identities && el('pre', { 'aria-label': 'Signing identities' }, identities.join('\n') || 'No valid identities found.')))));
	}

	function assessment({ name, extra }) {
		const { diff, problems, outside, next } = extra;
		if (!(diff.length || problems.length || outside.length || next)) return;
		const entitlements = diff.length > 0 && el('table', { class: 'entitlements', 'aria-label': 'Entitlements against the profile' },
			el('tbody', null, diff.map(item => {
				const value = item.status === 'ok' ? `In the profile: ${text(item.wanted)}` : item.status === 'missing'
					? `Missing from the profile: ${text(item.wanted)}` : `Target: ${text(item.wanted)} · Profile: ${text(item.granted)}`;
				return el('tr', null, el('th', { scope: 'row' }, item.key), el('td', { class: item.status === 'ok' ? 'ok' : 'error' }, value));
			})));
		const steps = outside.length > 0 && el('div', { class: 'outside' }, el('h3', null, 'Not Created by xcodebuild'),
			outside.map(item => el('p', null, `${item.what}: ${item.why} `, item.key && el('button', { role: 'link', class: 'quiet',
				'aria-label': `Open ${item.what}`, onclick: () => send({ type: 'openLink', key: item.key }) }, 'Open Page', icon('link')))));
		return el('div', { class: 'assessment' }, el('h3', null, name), problems.map(warning),
			next && el('p', null, next), entitlements, steps);
	}

	function profiles() {
		const columns = state.configurations.filter(config => Object.hasOwn(state.profiles, config.name))
			.map(config => ({ name: config.name, extra: state.profiles[config.name], profile: state.profiles[config.name].profile }));
		if (!columns.length) return;
		function profileName({ profile, extra }) {
			if (profile) return profile.name + (profile.managed ? ' (managed by Xcode)' : '');
			if (!extra.candidates) return 'No matching profile';
			return `No usable profile (${extra.candidates} ${extra.candidates === 1 ? 'candidate' : 'candidates'})`;
		}
		const rows = [['Profile', profileName, entry => !entry.profile ? 'error' : undefined]];
		if (columns.some(entry => entry.profile)) {
			rows.push(['Kind', entry => entry.profile?.kind],
				['Expiry', entry => entry.profile?.expiry, entry => entry.profile?.expires < Date.now() + 14 * 86400000 ? 'warn' : 'ok'],
				['Devices', entry => entry.profile?.allDevices ? 'All devices' : entry.profile?.devices],
				['Certificates', entry => entry.profile?.certificates]);
		}
		return el('section', { id: 'profiles', tabindex: '-1', 'aria-label': 'Provisioning Profiles' }, heading('Provisioning Profiles', 'profile'),
			comparison('Property', columns, rows), columns.map(assessment));
	}

	function render() {
		if (!state) return;
		const top = app.querySelector('.content')?.scrollTop ?? 0;
		const focused = document.activeElement.id;
		const main = el('main', { class: 'frame' }, configurations(), resources(), state.profiles && profiles());
		const content = el('div', { class: 'content' }, main);
		app.replaceChildren(header(), content);
		content.scrollTop = top;
		if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
	}

	window.addEventListener('message', event => {
		const message = event.data;
		if (message?.type === 'state' && message.state) {
			const reveal = message.profiles && busy.delete('readProfiles');
			state = { ...message.state, profiles: message.profiles };
			render();
			if (reveal) {
				const profiles = document.getElementById('profiles');
				profiles?.focus({ preventScroll: true });
				profiles?.scrollIntoView({ block: 'start' });
			}
		} else if (message?.type === 'identities' && Array.isArray(message.lines)) {
			busy.delete('listIdentities');
			identities = message.lines.map(String);
			render();
		} else if (message?.type === 'failed' && busy.delete(message.request)) {
			render();
		}
	});
	send({ type: 'ready' });
})();
