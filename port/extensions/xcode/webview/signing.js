'use strict';
// The Signing view. Every value comes from the extension as data and is shown with textContent; the page sends only
// fixed commands, and a link is a key of the extension's own list, never a URL.
(function () {
	const vscode = acquireVsCodeApi();
	const app = document.getElementById('app');
	let state;
	let identities;

	function el(tag, props, ...children) {
		const node = document.createElement(tag);
		for (const [key, value] of Object.entries(props ?? {})) {
			if (key === 'class') {
				node.className = value;
			} else if (key === 'text') {
				node.textContent = value;
			} else if (key.startsWith('on')) {
				node.addEventListener(key.slice(2), value);
			} else {
				node.setAttribute(key, value);
			}
		}
		for (const child of children.flat()) {
			if (child) {
				node.append(child);
			}
		}
		return node;
	}

	const send = message => vscode.postMessage(message);
	const row = (name, value, cls) => el('tr', {}, el('th', { text: name, scope: 'row' }), el('td', { text: value === '' || value === undefined ? 'Not set' : String(value), class: cls ?? (value ? '' : 'muted') }));
	const text = value => (Array.isArray(value) ? value.join(', ') : value === undefined ? 'none' : String(value));

	function configuration(config, extra) {
		const section = el('section', { 'aria-label': `${config.name} configuration` }, el('h2', { text: config.name }));
		const table = el('table', {}, row('Team', config.team), row('Signing style', config.style), row('Bundle identifier', config.bundleId));
		if (config.style === 'Manual') {
			table.append(row('Profile specifier', config.specifier));
		}
		table.append(row('Signing identity', config.identity), row('Entitlements file', config.entitlementsFile));
		section.append(table);
		if (config.entitlementsError) section.append(el('p', { class: 'warn', text: config.entitlementsError }));
		if (!extra) {
			section.append(el('p', { class: 'muted', text: 'Read the profiles to see which one a build would use.' }));
			return section;
		}
		const profile = extra.profile;
		const rows = el('table', {});
		if (profile) {
			rows.append(row('Profile', `${profile.name}${profile.managed ? ' (managed by Xcode)' : ''}`), row('Kind', profile.kind), row('Expiry', profile.expiry, profile.expires !== undefined && profile.expires < Date.now() + 14 * 86400000 ? 'warn' : 'ok'), row('Devices', profile.allDevices ? 'All devices' : String(profile.devices)), row('Certificates', String(profile.certificates)));
		} else {
			rows.append(row('Profile', `None of ${extra.candidates} candidate${extra.candidates === 1 ? '' : 's'} can be used`, 'bad'));
		}
		section.append(rows);
		if (extra.diff.length > 0) {
			const diff = el('table', { 'aria-label': 'Entitlements against the profile' });
			for (const item of extra.diff) {
				diff.append(el('tr', {}, el('th', { text: item.key, scope: 'row' }), el('td', { class: item.status === 'ok' ? 'ok' : 'bad', text: item.status === 'ok' ? `In the profile: ${text(item.wanted)}` : item.status === 'missing' ? `Missing from the profile: ${text(item.wanted)}` : `Differs: the target wants ${text(item.wanted)}, the profile has ${text(item.granted)}` })));
			}
			section.append(el('h3', { text: 'Entitlements against the profile' }), diff);
		}
		for (const problem of extra.problems) {
			section.append(el('p', { class: 'warn', text: problem }));
		}
		if (extra.next) {
			section.append(el('p', { text: extra.next }));
		}
		if (extra.outside.length > 0) {
			const list = el('ul', {});
			for (const item of extra.outside) {
				list.append(el('li', {}, el('span', { text: `${item.what}: ${item.why} ` }), el('a', { role: 'link', tabindex: '0', text: 'Open the page', onclick: () => send({ type: 'openLink', key: item.key }), onkeydown: event => { if (event.key === 'Enter') { send({ type: 'openLink', key: item.key }); } } })));
			}
			section.append(el('h3', { text: 'Not created by xcodebuild' }), list);
		}
		return section;
	}

	function render() {
		app.replaceChildren();
		if (!state) {
			return;
		}
		app.append(
			el('h1', { text: `${state.target}: Signing` }),
			el('p', { class: 'muted', text: 'Profiles are read from this Mac only when you ask. Nothing from them is logged.' }),
			el('div', { class: 'bar', role: 'toolbar', 'aria-label': 'Signing actions' },
				el('button', { text: 'Read Profiles', onclick: () => send({ type: 'readProfiles' }) }),
				el('button', { class: 'secondary', text: 'List Signing Identities', onclick: () => send({ type: 'listIdentities' }) }),
				el('button', { class: 'secondary', text: 'Create or Update Provisioning Profile...', onclick: () => send({ type: 'update' }) })),
		);
		if (identities) {
			app.append(el('h2', { text: 'Signing identities' }), el('pre', { text: identities.join('\n') || 'No valid identities found.' }));
		}
		for (const config of state.configurations) {
			app.append(configuration(config, state.profiles?.[config.name]));
		}
	}

	window.addEventListener('message', event => {
		const message = event.data;
		if (message?.type === 'state' && message.state) {
			state = { ...message.state, profiles: message.profiles };
			render();
		} else if (message?.type === 'identities' && Array.isArray(message.lines)) {
			identities = message.lines.map(String);
			render();
		}
	});
	send({ type: 'ready' });
})();
