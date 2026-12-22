'use strict';

// Editor tabs of a database project: one for each table, one for the results of each query file.
// They read over the agents' read-only connection, so a tab never waits for the panel or another
// tab. A statement that writes asks first and goes over the panel's connection.

const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { preview } = require('./drivers');
const { refusal } = require('./readonly');
const { dialectOf } = require('./shared');

const rowLimit = 1000;

function page(layout) {
	const read = file => readFileSync(path.join(__dirname, file), 'utf8');
	const nonce = randomUUID();
	return read('tab.html').replaceAll('$nonce', nonce).replace('$design', layout === 'islands' ? layout : 'classic')
		.replace('$css', () => read('panel.css'))
		.replace('$script', () => [read('grid.js'), read('results.js'), read('tab.js')].join('\n'));
}

// One row past the limit tells that there are more.
function select({ engine }, item, limit = rowLimit + 1) {
	if (engine === 'mongodb') return '{}';
	const text = engine === 'ozma' ? 'select * from ' + JSON.stringify(item.schema) + '.' + JSON.stringify(item.name) : preview(item, engine);
	return text.replace(/ limit 100$/, '') + ' limit ' + limit;
}

const nameOf = item => [item.schema, item.name].filter(Boolean).join('.');

// `host`: `session(profile)` the live login or undefined, `connect(profile)`, `allowed()`, `design()`,
// `writes(engine)`, `confirm(session, text)`, `askable()`, `ask(session, text)`, `newQuery(session, text)`
// and `openObject(session, item)`.
function create(vscode, host) {
	const tabs = new Map();
	let active;

	function open(key, title, icon, column, state) {
		const known = tabs.get(key);
		if (known) {
			Object.assign(known, state);
			known.panel.reveal(undefined, column !== vscode.ViewColumn.Active);
			return known;
		}
		const panel = vscode.window.createWebviewPanel('rscode.databases.tab', title, { viewColumn: column, preserveFocus: column !== vscode.ViewColumn.Active },
			{ enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
		panel.iconPath = new vscode.ThemeIcon(icon);
		const tab = { key, title, panel, ready: false, run: 0, ...state };
		tabs.set(key, tab);
		const focus = () => { if (panel.active) active = tab; else if (active === tab) active = undefined; };
		focus();
		panel.onDidChangeViewState(focus);
		panel.onDidDispose(() => {
			tab.closed = true;
			cancel(tab);
			tabs.delete(key);
			if (active === tab) active = undefined;
		});
		panel.webview.onDidReceiveMessage(message => receive(tab, message).catch(error => fail(tab, error.message)));
		panel.webview.html = page(host.design());
		return tab;
	}

	const send = (tab, message) => { if (!tab.closed && tab.ready && host.allowed()) tab.panel.webview.postMessage(message); };
	const fail = (tab, error, hint) => send(tab, { type: 'error', error, hint: hint ?? error });

	function cancel(tab) {
		if (!tab.request) return;
		host.session(tab.profile)?.agent().handle({ type: 'cancel', id: tab.request });
		tab.request = undefined;
	}

	// A login that ended comes back on the person's next request, with the remembered password if there is one.
	async function login(tab) {
		const session = host.session(tab.profile);
		if (session) return session;
		const reply = await host.connect(tab.profile);
		const next = host.session(tab.profile);
		if (!next && !tab.closed) reply.cancelled ? send(tab, { type: 'offline' }) : fail(tab, reply.error ?? 'The database is not connected.');
		return next;
	}

	async function load(tab) {
		cancel(tab);
		const run = ++tab.run, id = tab.request = randomUUID();
		const current = () => run === tab.run && !tab.closed && host.allowed();
		send(tab, { type: 'loading' });
		const session = await login(tab);
		if (!session || !current()) return;
		const { engine } = session.profile;
		const text = tab.item ? select(session.profile, tab.item) : tab.text;
		const start = Date.now();
		const refused = refusal(text, dialectOf(engine));
		let reply;
		if (refused && !host.writes(engine)) reply = { error: refused, hint: refused };
		else if (refused) {
			if (!await host.confirm(session, text)) return current() && send(tab, { type: 'cancelled' });
			if (!current()) return;
			reply = await write(session, text);
		} else {
			reply = await session.agent().handle({ type: 'query', source: session.id, id, text, item: engine === 'mongodb' ? tab.item : undefined, limit: rowLimit });
			if (!reply.error) reply = { columns: reply.columns.map(c => c.name), types: reply.columns.map(c => c.type), rows: reply.rows, clipped: reply.truncated, elapsed: reply.elapsed };
		}
		if (!current()) return;
		tab.request = undefined;
		if (reply.error) return fail(tab, reply.error, reply.hint);
		send(tab, { type: 'result', text, production: host.production(tab.profile), result: { elapsed: Date.now() - start, ...reply } });
	}

	// The panel's connection takes one request at a time.
	function write(session, text) {
		return new Promise(resolve => {
			const owner = { settle: data => resolve(data.error ? data : { ...data.result }) };
			if (!session.request({ type: 'query', text }, owner)) resolve({ error: 'Another statement is still running on this connection. Try again when it has finished.' });
		});
	}

	async function receive(tab, message) {
		if (!host.allowed()) return;
		const { type, text } = message;
		if (type === 'ready') {
			tab.ready = true;
			send(tab, { type: 'open', title: tab.title, object: tab.item && nameOf(tab.item), structure: !!tab.structure, askable: await host.askable(), query: tab.item && tab.profile.engine !== 'mongodb' });
			return load(tab);
		}
		if (type === 'run') return load(tab);
		if (type === 'copy' && typeof text === 'string') return vscode.env.clipboard.writeText(text);
		if (type === 'describe' && tab.item) {
			const session = await login(tab);
			if (!session) return;
			const { items, error } = await session.agent().handle({ type: 'describe', source: session.id, items: [tab.item] });
			return send(tab, { type: 'structure', columns: items?.[0].columns, error });
		}
		const session = host.session(tab.profile);
		if (!session) return fail(tab, 'The database is not connected. Refresh to connect again.');
		if (type === 'ask' && typeof text === 'string') return host.ask(session, text);
		if (type === 'query' && tab.item) return host.newQuery(session, select(session.profile, tab.item, 100));
		if (type === 'reference') {
			const item = session.catalog.find(item => nameOf(item) === message.name);
			if (item) return host.openObject(session, item);
		}
	}

	return {
		object(session, item) {
			const key = JSON.stringify([session.profile.id, item.kind, item.schema, item.name]);
			return open(key, item.name, 'table', vscode.ViewColumn.Active, { profile: session.profile, item, structure: session.profile.engine !== 'files' });
		},
		// One result tab for each query file, beside it.
		results(profile, file, text) {
			const known = tabs.get(file);
			const tab = open(file, path.basename(file) + ' · Results', 'output', vscode.ViewColumn.Beside, { profile, text });
			// A new page loads once it is ready.
			if (known) return load(tab);
		},
		// What the person looks at, for an agent.
		active: () => active && { profile: active.profile, item: active.item, text: active.text },
		design() { for (const tab of tabs.values()) send(tab, { type: 'design', design: host.design() }); },
		close() { for (const tab of [...tabs.values()]) tab.panel.dispose(); },
	};
}

module.exports = { create, nameOf, select };
