'use strict';

const vscode = require('vscode');
const { Worker } = require('node:worker_threads');
const { randomUUID } = require('node:crypto');
const { readFileSync, existsSync, realpathSync } = require('node:fs');
const path = require('node:path');

const { scrub, sourceName, dialectOf } = require(path.join(__dirname, 'shared.js'));
const { refusal } = require(path.join(__dirname, 'readonly.js'));
const sessionsOf = require(path.join(__dirname, 'session.js'));
const combines = require(path.join(__dirname, 'combine.js'));
// A package of its own carries a copy (port/tools/package/database-extensions.js).
const copied = path.join(__dirname, 'notify.js');
const { guarded, plain } = require(existsSync(copied) ? copied : path.join(__dirname, '../agent-workspace/lib/notify.js'));

const sessionLimit = 6;
// What a confirmation shows of a statement.
const rowWidth = 60, shownRows = 12;
// Engines whose editor can send a statement that writes.
const writable = ['postgres', 'mysql', 'mariadb', 'sqlite'];
const { sameItem } = sessionsOf;
const dataFile = /\.(csv|tsv|json|ndjson|jsonl)$/i;

// A source of files is named after its file or folder.
function filesProfile(uris, name) {
	if (uris.some(uri => uri.scheme !== 'file')) throw Error('Select local files.');
	// Resolved now, while the person means these files; a load refuses any that changed into a link.
	const paths = uris.map(uri => realpathSync(uri.fsPath)).sort();
	const first = path.basename(paths[0]);
	return { id: randomUUID(), engine: 'files', name: name || (paths.length > 1 ? first + ' +' + (paths.length - 1) : first), paths };
}
const sameFiles = (profile, paths) => profile.engine === 'files' && JSON.stringify(profile.paths) === JSON.stringify(paths);

function design() {
	return vscode.workspace.getConfiguration('rscode').get('design') === 'islands' ? 'islands' : 'classic';
}

function page(engines, tokenPath, layout = 'classic') {
	const read = file => readFileSync(path.join(__dirname, file), 'utf8');
	const nonce = randomUUID();
	return read('panel.html').replaceAll('$nonce', nonce).replace('$design', layout === 'islands' ? layout : 'classic')
		.replace('$css', () => read('panel.css'))
		.replace('$tokens', () => readFileSync(tokenPath, 'utf8'))
		.replace('$script', () => ['const engines = ' + JSON.stringify(engines) + ';', read('grid.js'), read('results.js'), read('panel.js')].join('\n'));
}

async function profileFor(input, engines) {
	const { engine } = input;
	if (!engines.includes(engine)) throw Error('Unsupported engine.');
	const field = key => typeof input[key] === 'string' ? input[key].trim() : '';
	const id = randomUUID();
	let name = field('name');
	if (engine === 'files') {
		const chosen = await vscode.window.showOpenDialog({ canSelectMany: true, canSelectFiles: true, canSelectFolders: true,
			openLabel: 'Open as Data', filters: { 'CSV, TSV and JSON': ['csv', 'tsv', 'json', 'ndjson', 'jsonl'] } });
		return chosen?.length ? filesProfile(chosen, name) : undefined;
	}
	if (engine === 'sqlite') {
		const [file] = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Open SQLite Database' }) || [];
		if (!file) return;
		if (file.scheme !== 'file') throw Error('Select a local database file.');
		return { id, engine, name: name || path.basename(file.fsPath), path: file.fsPath };
	}
	const host = field('host'), user = field('user'), database = field('database');
	if (!host) throw Error('Enter a host or instance.');
	if (engine === 'ozma') {
		for (const address of [host, database]) {
			if (!address || /^[\w-]+$/.test(address)) continue;
			const url = new URL(address);
			if (url.username || url.password || url.search || url.hash) throw Error('Use a URL without credentials or query parameters.');
		}
		return { id, engine, name: name || host, host, user, database };
	}
	const port = Number(input.port);
	if (!/^[\w.:-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 || !database || (!user && engine !== 'mongodb')) {
		throw Error('Check the host, port, database and user.');
	}
	return { id, name: name || database, engine, host, port, database, user, authSource: field('authSource'), tls: input.tls === true };
}

const failure = message => ({ error: message, hint: message });
const marked = production => production ? { production: true } : {};

// A modal does not scroll: blank lines go, and what is left out is the middle, counted, never the start or the end.
function excerpt(text) {
	const lines = text.split(/\r?\n/).filter(line => line.trim()).map(line => plain(line.replaceAll('\t', '    ')));
	const rows = lines.flatMap(line => {
		const points = [...line], out = [];
		for (let at = 0; at < points.length; at += rowWidth) out.push(points.slice(at, at + rowWidth).join(''));
		return out;
	});
	if (rows.length <= shownRows) return lines.join('\n');
	const half = shownRows / 2;
	return [...rows.slice(0, half), '… ' + (rows.length - shownRows) + ' more rows are not shown, read them in the query tab …', ...rows.slice(-half)].join('\n');
}

function activate(context, standalone = false) {
	const say = guarded(vscode.window);
	const ozma = standalone ? context.extensionPath : vscode.extensions.getExtension('rscode.ozma')?.extensionPath;
	const engines = standalone ? ['ozma'] : ['postgres', 'mysql', 'mariadb', 'mongodb', 'sqlite', 'files'];
	if (ozma && !standalone) engines.push('ozma');
	const bundled = path.join(__dirname, 'tokens.js');
	const tokenPath = existsSync(bundled) ? bundled : path.join(ozma || path.join(__dirname, '../ozma'), 'tokens.js');
	const updateCatalog = ozma ? require(tokenPath).register(vscode, context) : () => {};
	const documents = new WeakMap();
	const sessions = new Map();
	// Saved profiles whose password input is open or waiting, by profile id.
	const attempts = new Map();
	const prompts = new Set();
	const state = context.workspaceState;
	let panel, panelId, requested, asking, askable;
	// What the panel shows: a session id, or undefined for the home screen. `view` counts its moves.
	let shown, view = 0, clock = 0, published = [], inputs = Promise.resolve(), epoch = 0;
	let trusted = true, checking;
	const allowed = () => trusted && vscode.workspace.isTrusted;
	// Files inside the project are stored relative to it, so that the project can move.
	const root = () => {
		const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		try { return folder && realpathSync(folder); } catch { return folder; }
	};
	const rebased = (list, rebase) => {
		const base = root();
		return base ? list.map(p => p.engine === 'files' ? { ...p, paths: p.paths.map(file => rebase(base, file)) } : p) : list;
	};
	const within = (base, file) => {
		const relative = path.relative(base, file);
		return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ? file : relative || '.';
	};
	const profiles = () => rebased(state.get('connections', []), (base, file) => path.resolve(base, file));
	const keep = list => state.update('connections', rebased(list, within));
	const send = message => allowed() && panel?.webview.postMessage(message);
	const location = ({ engine, path: file, paths, host, port, database }) => engine === 'sqlite' ? file
		: engine === 'files' ? paths[0] + (paths.length > 1 ? ' and ' + (paths.length - 1) + ' more' : '')
		: engine === 'ozma' ? host : host && host + ':' + port + (database ? '/' + database : '');
	// The mark can be set or removed after a login started, so it is read when it matters.
	const production = profile => (profiles().find(p => p.id === profile.id) ?? profile).production === true;
	const card = p => ({ id: p.id, engine: p.engine, name: p.name, location: location(p), production: production(p) });
	const live = () => [...sessions.values()].filter(session => session.loaded);
	const offline = () => {
		const open = new Set([...sessions.values()].map(session => session.profile.id));
		return profiles().filter(p => engines.includes(p.engine) && !open.has(p.id)).sort((a, b) => (b.used ?? 0) - (a.used ?? 0));
	};
	const roster = () => ({
		sessions: live().map(session => ({ ...card(session.profile), id: session.id })),
		saved: offline().map(card),
	});
	const source = session => ({ id: session.id, name: session.name, engine: dialectOf(session.profile.engine), ...marked(production(session.profile)) });
	const focused = engine => live().filter(session => !engine || session.profile.engine === engine)
		.sort((a, b) => b.focus - a.focus)[0];

	// FunQL tokens have one catalog: that of the Ozma session the user looked at last.
	function publishCatalog() {
		const items = focused('ozma')?.catalog ?? [];
		if (items !== published && (items.length || published.length)) updateCatalog(published = items);
	}

	function focus(session) {
		session.focus = ++clock;
		publishCatalog();
	}

	function home(error, extra) {
		shown = undefined;
		view++;
		const { sessions: open, saved } = roster();
		send({ type: 'home', profiles: saved, sessions: open, engine: requested?.engine, error,
			connecting: [...sessions.values()].some(s => !s.loaded && s.wants?.owner === panelId), ...extra });
	}

	// The list changed behind the panel's back. Unlike `home`, this leaves a half-filled form alone.
	const update = notice => send({ type: 'sessions', ...roster(), ...(notice && { notice }) });

	function catalogMessage(session, initial, draft) {
		const { engine, name } = session.profile;
		if (draft && requested?.item) draft.index = session.catalog.findIndex(i => sameItem(i, requested.item));
		return { type: 'catalog', session: session.id, items: session.catalog, engine, name, initial, crm: engine === 'ozma',
			draft, production: production(session.profile), ...roster() };
	}

	// Moves the panel to a session.
	function show(session, extra) {
		shown = session.id;
		view++;
		focus(session);
		const draft = session.profile.engine === 'ozma' ? requested?.draft : undefined;
		send({ ...catalogMessage(session, true, draft), show: true, ...extra });
		requested = undefined;
	}

	const environment = {
		vscode, Worker, setTimeout, clearTimeout, env: process.env, ozma, documents, allowed, canDispatch, focus,
		checking: () => checking,
		save(session, save) {
			const saved = profiles(), used = Date.now(), { profile } = session;
			if (save) return keep([...saved, { ...profile, used }]);
			if (saved.some(p => p.id === profile.id)) {
				// Only orders the home screen; the catalog does not wait for it.
				void keep(saved.map(p => p.id === profile.id ? { ...p, used } : p));
			}
		},
		replied,
		removed(session, reason) {
			sessions.delete(session.id);
			combine.drop(session.id, reason);
			publishCatalog();
		},
		// The session ended on its own: a time limit, a dead worker or an idle half hour.
		ended(session, reason) {
			if (shown === session.id || (session.wants?.owner && shown === undefined)) {
				requested = undefined;
				home(reason);
			} else {
				update(session.profile.name + ': ' + reason);
			}
		},
	};

	function replied(session, task, data) {
		if (task.connecting) return connected(session, data);
		// The session outlives its panel. A new panel gets its own draft, never the abandoned panel's reply.
		if (task.owner !== panelId) {
			if (panelId && task.reopen === panelId && task.view === view) show(session);
			return;
		}
		const tag = { session: session.id };
		if (data.error) send({ type: 'error', error: data.error, hint: data.hint, ...tag });
		else if (data.items) {
			send(catalogMessage(session, false));
			if (session.profile.engine === 'ozma') publishCatalog();
		} else if (data.published) send({ type: 'published', revision: data.revision, ...tag });
		else if (typeof data.source === 'string') send({ type: 'source', text: data.source, revision: data.revision, index: task.index, ...tag });
		else send({ type: 'result', ...data, elapsed: Date.now() - task.start, preview: task.type === 'preview', ...tag });
	}

	// The first catalog of a session, or the failure to get one.
	function connected(session, data) {
		const { wants } = session;
		if (data.error) {
			if (!panelId) return;
			if (!wants) return update();
			if (wants.owner !== panelId) {
				if (shown === undefined) home(data.error);
				else send({ type: 'connectError', error: data.error });
			} else if (wants.home && wants.view === view) {
				send({ type: 'error', error: data.error, hint: data.hint });
			} else {
				send({ type: 'connectError', error: session.profile.name + ': ' + data.error });
			}
			return;
		}
		session.opened();
		const asked = wants && (wants.owner === panelId ? wants.view === view : wants.reopen === panelId && wants.reopenView === view);
		if (asked && panelId) show(session);
		else {
			publishCatalog();
			if (panelId) update();
		}
	}

	// Ends every session: the extension is leaving or trust is gone.
	function stopAll() {
		epoch++;
		for (const token of prompts) token.cancel();
		asking = undefined;
		requested = undefined;
		shown = undefined;
		const reason = allowed() ? 'The database was disconnected.' : 'Workspace trust was removed.';
		combine.reset(reason);
		for (const session of [...sessions.values()]) session.stop(reason);
	}

	// Opens a saved or new profile: the password input, then a session that loads its catalog.
	// Resolves to { session }, { cancelled: true } or { error }.
	function open(profile, { wants, agent, save } = {}) {
		const existing = attempts.get(profile.id);
		if (existing) {
			if (wants) existing.wants = wants;
			existing.agent ||= agent;
			return existing.promise;
		}
		if (sessions.size + attempts.size >= sessionLimit) {
			return Promise.resolve(failure('Six connections are open. Disconnect one first.'));
		}
		const attempt = { wants, agent };
		attempts.set(profile.id, attempt);
		return attempt.promise = dial(profile, attempt, save).finally(() => attempts.delete(profile.id));
	}

	async function dial(profile, attempt, save) {
		const started = epoch;
		const kept = () => profiles().some(p => p.id === profile.id);
		const stored = kept();
		// A panel that closed takes its own question with it, unless an agent waits for the same answer.
		const wanted = () => started === epoch && allowed() && (attempt.agent || attempt.wants?.owner === panelId);
		let password = '';
		if (profile.engine !== 'sqlite' && (profile.user || profile.engine === 'ozma')) {
			const label = profile.engine !== 'ozma' ? 'Password' : profile.user ? 'Client Secret' : 'Access Token';
			const prompt = [label, profile.name !== profile.host && profile.name, profile.host,
				profile.engine === 'ozma' && profile.user && (profile.database || 'account.ozma.io')].filter(Boolean).join(' · ');
			// The host shows one input at a time; a second one would dismiss the first.
			const turn = inputs.then(async () => {
				if (!wanted()) return;
				const token = vscode.CancellationTokenSource && new vscode.CancellationTokenSource();
				const cancel = { cancel: () => token?.cancel() };
				prompts.add(cancel);
				try {
					return await vscode.window.showInputBox({ password: true, ignoreFocusOut: true, prompt }, token?.token);
				} finally {
					prompts.delete(cancel);
					token?.dispose();
				}
			});
			inputs = turn.then(() => {}, () => {});
			password = await turn;
			if (password === undefined) return { cancelled: true };
		}
		// A profile forgotten while its password was asked is not connected.
		if (!wanted() || !await canDispatch() || !wanted() || (stored && !kept())) return { cancelled: true };
		let name = sourceName(profile);
		const names = new Set([...sessions.values()].map(session => session.name));
		for (let n = 2; names.has(name); n++) name = sourceName(profile) + ' ' + n;
		// Each login owns its editor links, including a second login to the same saved profile.
		const session = sessionsOf.create(environment, { profile, password, name });
		session.wants = attempt.wants;
		sessions.set(session.id, session);
		session.request({ type: 'catalog', connecting: true, save }, attempt.wants?.owner);
		return { session };
	}

	async function connect(message, owner) {
		const wants = { owner, view, home: shown === undefined };
		const question = asking = {};
		try {
			const profile = message.id ? profiles().find(p => p.id === message.id) : await profileFor(message.profile, engines);
			if (owner !== panelId || asking !== question || !allowed()) return;
			const cancelled = () => send(wants.home ? { type: 'cancelled' } : { type: 'connectError' });
			if (!profile || !engines.includes(profile.engine)) return cancelled();
			const existing = [...sessions.values()].find(session => session.profile.id === profile.id);
			if (existing?.loaded) return show(existing);
			if (existing) return void (existing.wants = wants);
			const outcome = await open(profile, { wants, save: !message.id && message.save === true });
			if (owner !== panelId || asking !== question) return;
			if (outcome.cancelled) cancelled();
			else if (outcome.error) send({ type: wants.home ? 'error' : 'connectError', error: outcome.error });
		} finally {
			if (asking === question) asking = undefined;
		}
	}

	// "Open as Data" from the Explorer: the live source of these files, else a new one.
	async function openData(profile, owner) {
		const existing = [...sessions.values()].find(session => sameFiles(session.profile, profile.paths));
		if (existing?.loaded) return show(existing);
		home();
		const wants = { owner, view, home: true };
		if (existing) return void (existing.wants = wants);
		send({ type: 'opening' });
		const outcome = await open(profiles().find(p => sameFiles(p, profile.paths)) ?? profile, { wants });
		if (outcome.error && owner === panelId) send({ type: 'error', error: outcome.error });
		const session = outcome.session;
		if (session && !(await session.ready).error) void offerSave(session);
	}

	// Asked once for each set of files; the connection works either way.
	async function offerSave({ profile }) {
		const key = JSON.stringify(profile.paths);
		const offered = state.get('offeredFiles', []);
		const saved = () => profiles().some(p => p.id === profile.id || sameFiles(p, profile.paths));
		if (offered.includes(key) || saved()) return;
		await state.update('offeredFiles', [...offered.slice(-49), key]);
		const answer = await say.showInformationMessage(
			'Save ' + profile.name + ' in this project so that boards can reconnect to it?', 'Save in This Project');
		if (answer !== 'Save in This Project' || !allowed() || saved()) return;
		await keep([...profiles(), { ...profile, used: Date.now() }]);
		if (panelId) update();
	}

	// The same connect for an agent: no panel is opened or moved.
	async function connectSaved(id) {
		const profile = profiles().find(p => p.id === id);
		if (!profile || !engines.includes(profile.engine)) return failure('This saved connection no longer exists.');
		let session = [...sessions.values()].find(session => session.profile.id === id);
		if (!session) {
			const outcome = await open(profile, { agent: true });
			if (!outcome.session) return outcome;
			session = outcome.session;
		}
		const ready = await session.ready;
		return ready.error ? ready : { source: source(session) };
	}

	// The host can keep its old workspace.isTrusted after a restart veto. A command
	// invocation never supplies a trust value or authorizes disconnecting a worker.
	async function checkTrust(initial) {
		const command = '_isle.databases.workspaceTrusted';
		let result;
		try {
			if (initial && !(await vscode.commands.getCommands(false)).includes(command)) return;
			result = await vscode.commands.executeCommand(command);
		} catch {
			return; // Standalone VS Code has no native workbench command.
		}
		if (typeof result !== 'boolean') return;
		trusted = result;
		if (!trusted) {
			const previous = panel;
			panel = panelId = undefined;
			stopAll();
			previous?.dispose();
		}
	}

	function verifyTrust(initial = false) {
		const probe = checking ? checking.then(() => checkTrust(initial)) : checkTrust(initial);
		checking = probe;
		return probe.finally(() => {
			if (checking === probe) checking = undefined;
		});
	}

	async function canDispatch() {
		while (checking) await checking;
		return allowed();
	}

	const combine = combines.create({ session: id => sessions.get(id) });

	async function agentRequest(request) {
		const { type } = request ?? {};
		if (!await canDispatch()) return type === 'sources' ? { sources: [], saved: [] } : failure('Trust this workspace to open databases.');
		if (type === 'sources') {
			return {
				sources: live().map(source),
				saved: offline().map(p => ({ id: p.id, name: sourceName(p), engine: dialectOf(p.engine), ...marked(p.production) })),
			};
		}
		if (type === 'connect') return connectSaved(request.saved);
		if (type === 'combine') return combine.run(request);
		if (type === 'check' && request.inputs !== undefined) return combine.check(request);
		if (type === 'cancel') {
			combine.cancel(request.id);
			await Promise.all(live().map(session => session.agent().handle({ ...request, source: session.id })));
			return {};
		}
		const session = sessions.get(request?.source);
		if (!session?.loaded) return failure('This data source is no longer connected. Add it again.');
		session.touch();
		return session.agent().handle(request);
	}

	// The page asked for the panel's first screen.
	function ready(owner) {
		void offerAgent(owner);
		if (requested?.files) {
			const { files } = requested;
			requested = undefined;
			return openData(files, owner);
		}
		const wanted = requested?.engine;
		const session = wanted ? requested.session ?? focused(wanted) : focused();
		if (session && !session.stopped) {
			// With nothing else to switch to, the reply in flight draws the first screen.
			if (session.pending && sessions.size === 1) {
				shown = session.id;
				session.pending.reopen = owner;
				session.pending.view = view;
			} else {
				show(session, session.pending && { busy: true });
				if (session.pending) Object.assign(session.pending, { reopen: owner, view });
			}
			return;
		}
		const connecting = !live().length && [...sessions.values()].find(s => s.wants);
		if (connecting) {
			Object.assign(connecting.wants, { reopen: owner, reopenView: view });
			return;
		}
		home();
	}

	async function handle(message, owner) {
		if (checking) await canDispatch();
		if (!allowed() || panelId !== owner) return;
		const { type, index, text, mode } = message;
		// A page names the session it acts on; one that is gone is not replaced by another.
		const session = sessions.get(message.session ?? shown);
		session?.touch();
		if (type === 'ready') return ready(owner);
		if (type === 'copy' && typeof text === 'string') {
			await vscode.env.clipboard.writeText(text);
			if (panelId === owner) send({ type: 'copied', session: session?.id });
			return;
		}
		if (type === 'home') {
			requested = undefined;
			return home(undefined, { form: message.form === true });
		}
		if (type === 'switch') {
			if (!session?.loaded) return update();
			shown = session.id;
			view++;
			focus(session);
			if (message.cached) return;
			send({ ...catalogMessage(session, true), show: true, ...(session.pending && { busy: true }) });
			if (session.pending) Object.assign(session.pending, { reopen: owner, view });
			return;
		}
		if (['connect', 'forget', 'rename', 'production'].includes(type)) {
			if (asking) return;
			if (type === 'connect') return connect(message, owner);
			if (type === 'forget') return forget(message.id, owner);
			return edit(message, owner);
		}
		if (!session) return;
		if (type === 'ask') return askAgent(session, text);
		if (session.asking) return;
		if (type === 'describe') return describe(session, index, owner);
		if (type === 'disconnect') {
			if (await session.disconnect()) {
				session.stop('The database was disconnected.');
				requested = undefined;
				if (panelId === owner) home();
			}
			return;
		}
		if (session.pending || !session.loaded) return;
		const { profile, catalog } = session;
		if (type === 'crm' && profile.engine === 'ozma' && catalog[index]?.kind === 'View') {
			await session.openUserView({ item: catalog[index], text: mode === 'funql' ? text : undefined, revision: message.revision, args: message.argumentsText });
		} else if (type === 'editor' && typeof text === 'string') {
			const language = mode === 'javascript' ? 'javascript' : mode === 'funql' ? 'funql' : mode === 'view' || mode === 'filter' ? 'json' : 'sql';
			const item = catalog[index];
			const document = await vscode.workspace.openTextDocument({ language, content: text });
			if (!await canDispatch() || panelId !== owner || session.stopped) return;
			if (item && profile.engine === 'ozma' && (mode === 'funql' || mode === 'javascript')) {
				documents.set(document, { profile, item, revision: message.revision, argumentsText: message.argumentsText });
			}
			await vscode.window.showTextDocument(document, vscode.ViewColumn.Beside);
		} else if (type === 'publish' && profile.engine === 'ozma' && ['View', 'Action', 'Trigger', 'Module'].includes(catalog[index]?.kind)) {
			const item = catalog[index];
			const question = session.asking = {};
			try {
				const answer = await say.showWarningMessage(
					'Publish ' + (item.kind === 'View' ? 'UserView' : item.kind) + ' ' + (item.kind === 'Trigger' ? '' : item.schema + '.') + item.name + ' on ' + profile.host + '?',
					{ modal: true, detail: item.kind === 'View' ? 'This replaces the shared FunQL source.' : 'This replaces server-side JavaScript for everyone on this instance.' }, 'Publish');
				if (!await canDispatch() || session.stopped || owner !== panelId) return;
				if (answer === 'Publish') session.request({ type, index, text, revision: message.revision }, owner);
				else send({ type: 'cancelled', session: session.id });
			} finally {
				if (session.asking === question) session.asking = undefined;
			}
		} else if (type === 'query' && production(profile) && writable.includes(profile.engine) && typeof text === 'string' && refusal(text, profile.engine)) {
			await confirmWrite(session, { type, index, text, mode, argumentsText: message.argumentsText }, owner);
		} else if (['catalog', 'preview', 'source', 'query'].includes(type)) {
			session.request({ type, index, text, mode, argumentsText: message.argumentsText }, owner);
		}
	}

	async function confirmWrite(session, message, owner) {
		const question = session.asking = {};
		try {
			const { text } = message;
			const answer = await say.showWarningMessage('Run a write statement on ' + session.profile.name + '?',
				{ modal: true, detail: 'This connection is marked as production.\n\n' + excerpt(text) }, 'Run on Production');
			if (!await canDispatch() || session.stopped || owner !== panelId) return;
			if (answer === 'Run on Production') session.request(message, owner);
			else send({ type: 'cancelled', session: session.id });
		} finally {
			if (session.asking === question) session.asking = undefined;
		}
	}

	async function forget(id, owner) {
		const profile = profiles().find(p => p.id === id);
		if (!profile) return;
		const question = asking = {};
		try {
			const answer = await say.showWarningMessage('Forget the connection ' + profile.name + '?',
				{ modal: true, detail: 'It is removed from this project. The database is not changed.' }, 'Forget');
			if (answer === 'Forget') await keep(profiles().filter(p => p.id !== id));
			if (panelId === owner) home();
		} finally {
			if (asking === question) asking = undefined;
		}
	}

	// Rename, or set and remove the production mark.
	async function edit({ type, id }, owner) {
		const profile = profiles().find(p => p.id === id);
		if (!profile) return;
		const question = asking = {};
		try {
			let change = { production: !profile.production };
			if (type === 'rename') {
				const name = (await vscode.window.showInputBox({ prompt: 'Connection Name', value: profile.name }))?.trim();
				change = name ? { name } : undefined;
			}
			if (change) await keep(profiles().map(p => p.id === id ? { ...p, ...change } : p));
			if (panelId === owner) home();
		} finally {
			if (asking === question) asking = undefined;
		}
	}

	// The same describe the agent uses, beside the panel's single pending request.
	async function describe(session, index, owner) {
		const item = session.catalog[index];
		if (!session.loaded || !item) return;
		const { items, error } = await session.agent().handle({ type: 'describe', source: session.id, items: [item] });
		if (panelId === owner) send({ type: 'structure', session: session.id, index, columns: items?.[0].columns, error });
	}

	function revealData(uri, uris) {
		// Activation asks about trust first; a panel made after that would forget the files.
		if (checking) return checking.then(() => revealData(uri, uris));
		const chosen = (uris?.length ? uris : [uri ?? vscode.window.activeTextEditor?.document.uri]).filter(Boolean)
			// A selection can hold other files too; folders have no known extension.
			.filter((one, _, all) => all.length === 1 || dataFile.test(one.fsPath));
		if (!allowed()) return vscode.window.showErrorMessage('Trust this workspace to open databases.');
		if (!chosen.length) return reveal();
		let profile;
		try { profile = filesProfile(chosen); } catch (error) { return say.showErrorMessage(error.message); }
		if (panel) {
			panel.reveal();
			return openData(profile, panelId);
		}
		reveal();
		requested = { files: profile };
	}

	async function offerAgent(owner) {
		askable ??= Promise.resolve(vscode.commands.getCommands?.(false))
			.then(commands => commands?.includes('_isle.agents.askData') === true, () => false);
		if (await askable && panelId === owner) send({ type: 'askable' });
	}

	async function askAgent(session, text) {
		if (!session.loaded || typeof text !== 'string') return;
		// Driver messages inside the draft can name the server and the account.
		await vscode.commands.executeCommand('_isle.agents.askData', { source: source(session), text: scrub(text, session.profile, undefined, 6000) });
	}

	function reveal(engine, draft, origin) {
		if (checking) return checking.then(() => reveal(engine, draft, origin));
		const owner = origin && live().find(session => session.profile === origin);
		if (origin && !owner) return vscode.window.showErrorMessage('This editor belongs to a previous connection. Open the source again to merge your changes.');
		if (!allowed()) return vscode.window.showErrorMessage('Trust this workspace to open databases.');
		const current = sessions.get(shown);
		const target = owner ?? (engine && (current?.profile.engine === engine ? current : focused(engine)));
		if (panel) {
			panel.reveal();
			if (target) {
				requested = undefined;
				if (draft && (target.pending || target.asking)) return vscode.window.showInformationMessage('Wait for the current request to finish.');
				if (target.id !== shown) send({ type: 'show', session: target.id });
				if (draft) send({ type: 'draft', session: target.id, draft });
				return;
			}
			if (engine) {
				requested = { engine, draft };
				home();
			}
			return;
		}
		requested = { engine, draft, session: target, item: target?.catalog[draft?.index] };
		panel = vscode.window.createWebviewPanel('rscode.databases', standalone ? 'Ozma' : 'Databases', vscode.ViewColumn.Active,
			{ enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
		const id = panelId = {};
		askable = undefined;
		panel.onDidDispose(() => {
			if (panelId !== id) return;
			panel = panelId = undefined;
		});
		panel.webview.onDidReceiveMessage(message => handle(message, id).catch(e => {
			// On the home screen no session is on the page to file the error under.
			if (panelId === id) send({ type: 'error', error: e.message, session: shown && (message.session ?? shown) });
		}));
		panel.webview.html = page(engines, tokenPath, design());
		context.subscriptions.push(panel);
	}

	context.subscriptions.push({ dispose: stopAll }, vscode.workspace.onDidChangeConfiguration(event => {
		if (panel && event.affectsConfiguration('rscode.design')) send({ type: 'design', design: design() });
	}));
	const register = (id, handler) => context.subscriptions.push(vscode.commands.registerCommand(id, handler));
	register('_isle.databases.checkTrust', () => verifyTrust());
	register('_isle.databases.agent', agentRequest);
	const views = () => [...sessions.values()].flatMap(session => [...session.userViews]);
	if (ozma) register('_isle.ozma.watch', async (routingKey, tokens) => {
		if (typeof routingKey !== 'string' || !await canDispatch()) return;
		return views().find(view => view.routingKey === routingKey)?.watch(tokens);
	});
	if (ozma) register('_isle.ozma.labels', async (routingKey, request) => {
		if (typeof routingKey !== 'string' || !await canDispatch()) return;
		return views().find(view => view.routingKey === routingKey)?.labels(request);
	});
	// Activation itself can happen after a restart was vetoed.
	if (vscode.commands.getCommands) void verifyTrust(true);
	if (!standalone) register('rscode.databases.open', engine => reveal(engine === 'ozma' ? engine : undefined));
	else register('rscode.ozma.open', () => reveal('ozma'));
	if (!standalone) register('rscode.databases.openData', revealData);
	if (ozma) register(standalone ? 'rscode.ozma.fromEditor' : 'rscode.databases.ozmaEditor', () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor) return;
		const { document, selection } = editor;
		const mode = ['javascript', 'javascriptreact'].includes(document.languageId) ? 'javascript'
			: document.languageId === 'sql' ? 'sql' : 'funql';
		const link = documents.get(document);
		const owner = link && live().find(session => session.profile === link.profile);
		const index = owner && selection.isEmpty ? owner.catalog.findIndex(item => sameItem(item, link.item)) : -1;
		reveal('ozma', {
			mode, index, text: document.getText(selection.isEmpty ? undefined : selection),
			...(index >= 0 && { revision: link.revision, argumentsText: link.argumentsText }),
		}, link?.profile);
	});
}

module.exports = { activate, page };
