'use strict';

const vscode = require('vscode');
const { Worker } = require('node:worker_threads');
const { randomUUID } = require('node:crypto');
const { existsSync, realpathSync } = require('node:fs');
const { lstat, mkdir, readdir, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { URL } = require('node:url');

const { scrub, sourceName, dialectOf } = require(path.join(__dirname, 'shared.js'));
const { refusal, measures, statementAt } = require(path.join(__dirname, 'readonly.js'));
const { codeOf } = require(path.join(__dirname, 'agent-host.js'));
const sessionsOf = require(path.join(__dirname, 'session.js'));
const combines = require(path.join(__dirname, 'combine.js'));
const projects = require(path.join(__dirname, 'project.js'));
const vaults = require(path.join(__dirname, 'vault.js'));
const trees = require(path.join(__dirname, 'tree.js'));
const objectTabs = require(path.join(__dirname, 'tabs.js'));
const sourcesOf = require(path.join(__dirname, 'sources.js'));
// A package of its own carries a copy (port/tools/package/database-extensions.js).
const copied = path.join(__dirname, 'notify.js');
const { guarded, plain } = require(existsSync(copied) ? copied : path.join(__dirname, '../agent-workspace/lib/notify.js'));

const sessionLimit = 6;
// What a confirmation shows of a statement.
const rowWidth = 60, shownRows = 12;
// Engines whose editor can send a statement that writes.
const writable = ['postgres', 'mysql', 'mariadb', 'sqlite'];
const { isMain, sameItem } = sessionsOf;
// The server refused the account, not the address: PostgreSQL, MySQL, MongoDB and Ozma. An OAuth
// server may answer a wrong password with 400 invalid_grant (RFC 6749 section 5.2).
const refusedLogin = ({ code, error }) => ['28P01', '28000', 'ER_ACCESS_DENIED_ERROR', '18'].includes(String(code)) || /\b401\b|\bOAuth invalid_grant\b/.test(error);
const dataFile = /\.(csv|tsv|json|ndjson|jsonl)$/i;

// A value of a project file in a question: one line, and a long one keeps both of its ends.
function shownValue(value) {
	const points = [...plain(value ?? '').replace(/\s+/g, ' ')];
	return points.length <= 96 ? points.join('')
		: points.slice(0, 64).join('') + ' … ' + (points.length - 96) + ' more characters … ' + points.slice(-32).join('');
}

// The server of an address is never shortened, only what follows it.
function shownAddress(address, rest = '') {
	try {
		const { origin, pathname } = new URL(address);
		if (origin !== 'null') return origin + shownValue(pathname);
	} catch {}
	return plain(address) + shownValue(rest);
}

// A source of files is named after its file or folder.
function filesProfile(uris, name) {
	if (uris.some(uri => uri.scheme !== 'file')) throw Error('Select local files.');
	// Resolved now, while the person means these files; a load refuses any that changed into a link.
	const paths = uris.map(uri => realpathSync(uri.fsPath)).sort();
	const first = projects.visible(path.basename(paths[0]));
	return { id: randomUUID(), engine: 'files', name: name || (paths.length > 1 ? first + ' +' + (paths.length - 1) : first), paths };
}
const sameFiles = (profile, paths) => profile.engine === 'files' && JSON.stringify(profile.paths) === JSON.stringify(paths);

async function profileFor(input, engines) {
	const { engine } = input;
	if (!engines.includes(engine)) throw Error('Unsupported engine.');
	const field = key => typeof input[key] === 'string' ? projects.visible(input[key]).trim() : '';
	const id = randomUUID(), remember = input.remember === true && { remember: true };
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
		return { id, engine, name: name || projects.visible(path.basename(file.fsPath)), path: file.fsPath };
	}
	const host = field('host'), user = field('user'), database = field('database');
	if (!host) throw Error('Enter a host or instance.');
	if (engine === 'ozma') {
		if (!projects.reachable({ engine, host, database })) throw Error('Use an instance name, or a URL without credentials or query parameters.');
		const username = field('username');
		if (username && !user) throw Error('Enter the client ID to sign in with a user name.');
		return { id, engine, name: name || host, host, user, database, ...username && { username }, ...remember };
	}
	const port = Number(input.port);
	if (!projects.reachable({ engine, host, port, database, user })) {
		throw Error('Check the host, port, database and user.');
	}
	return { id, name: name || database, engine, host, port, database, user, authSource: field('authSource'), tls: input.tls === true, ...remember };
}

// What the form of an Ozma connection carries besides the profile: `typedIn` is a whole login, `secret`
// a client secret whose password is still to be asked. With neither, everything is asked.
function credentials(profile, message) {
	if (profile.engine !== 'ozma') return {};
	const [secret, password] = ['secret', 'password'].map(key => typeof message[key] === 'string' ? message[key] : '');
	if (secret && !profile.user) throw Error('Enter the client ID of this client secret.');
	if (password && !profile.username) throw Error('Enter the user name of this password.');
	if (profile.username) {
		// A later login asks for the client secret too.
		if (secret) profile.confidential = true;
		return password ? { typedIn: vaults.pack(profile, password, secret) } : { secret };
	}
	return { typedIn: secret || undefined };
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
	const sessions = new Map();
	// Saved profiles whose password input is open or waiting, by profile id.
	const attempts = new Map();
	const prompts = new Set();
	const project = standalone ? undefined : projects.open(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath, context.workspaceState);
	const state = project ?? context.workspaceState;
	let scope = context.workspaceState.get('passwordScope');
	if (!scope) void context.workspaceState.update('passwordScope', scope = randomUUID());
	const vault = vaults.create(context.secrets, scope);
	// A project file can come from somebody else. What it names is opened on its own only after the
	// person connected it once on this computer.
	const approved = profile => context.workspaceState.get('approvedConnections', []).includes(vaults.addressOf(profile));
	const approve = async profile => {
		if (approved(profile)) return;
		await context.workspaceState.update('approvedConnections', [...context.workspaceState.get('approvedConnections', []).slice(-49), vaults.addressOf(profile)]);
	};
	// Typed passwords to remember once the server accepted them, and the logins that used a remembered one.
	const typed = new WeakMap(), recalled = new WeakSet();
	let panel, panelId, requested, asking, askable;
	// What the panel shows: a session id, or undefined for the home screen. `view` counts its moves.
	let shown, view = 0, clock = 0, published = [], inputs = Promise.resolve(), epoch = 0;
	let trusted = true, checking, tree, tabs, work;
	const refreshTree = () => {
		tree?.refresh();
		if (project) {
			offerSources();
			offerMain();
		}
	};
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
	const keep = async list => {
		await state.update('connections', rebased(list, within));
		refreshTree();
	};
	const send = message => allowed() && panel?.webview.postMessage(message);
	const location = ({ engine, path: file, paths, host, port, database }) => engine === 'sqlite' ? file
		: engine === 'files' ? paths[0] + (paths.length > 1 ? ' and ' + (paths.length - 1) + ' more' : '')
		: engine === 'ozma' ? host : host && host + ':' + port + (database ? '/' + database : '');
	// The mark can be set or removed after a login started, so it is read when it matters.
	const production = profile => (profiles().find(p => p.id === profile.id) ?? profile).production === true;
	const card = p => ({ id: p.id, engine: p.engine, name: p.name, location: location(p), production: production(p), remember: p.remember === true });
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
		send({ type: 'home', engines, project: !!project, profiles: saved, sessions: open, engine: requested?.engine, error,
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
		vscode, Worker, setTimeout, clearTimeout, env: process.env, ozma, allowed, canDispatch, focus,
		checking: () => checking,
		save(session, save) {
			// A project file that cannot be read is left alone, and the login works without it.
			if (project?.problem) return;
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
			refreshTree();
			sources?.refresh(session.profile.id);
		},
		// The session ended on its own: a time limit, a dead worker or an idle half hour.
		ended(session, reason, connecting) {
			if (connecting) refusals.set(session.profile.id, reason);
			if (shown === session.id || (session.wants?.owner && shown === undefined)) {
				requested = undefined;
				home(reason);
			} else {
				update(session.profile.name + ': ' + reason);
			}
		},
	};

	const sources = environment.sources = ozma && sourcesOf.create({
		vscode, state: context.workspaceState, plain, sameItem, allowed, once,
		session: id => live().find(session => session.profile.id === id),
		confirm: confirmPublish,
		connection: id => ({ error: refusals.get(id), connecting: starting || attempts.has(id) || [...sessions.values()].some(session => session.profile.id === id && !session.loaded) }),
		connect: connectSaved,
	});
	// Why each saved connection could not be opened last, by profile id.
	const refusals = new Map();
	// Until the saved connections of a project have been started, each can still be on its way.
	let starting = !!project;
	if (sources) context.subscriptions.push(sources);

	// A request of something other than the panel. Resolves to its reply, with `error` when it was refused.
	function once(session, message) {
		return new Promise(resolve => {
			if (!session.request(message, { settle: resolve })) resolve(failure('Another request is still running on this connection. Try again in a moment.'));
		});
	}

	async function confirmPublish(session, item) {
		const question = session.asking = {};
		try {
			const answer = await say.showWarningMessage(
				'Publish ' + (item.kind === 'View' ? 'UserView' : item.kind) + ' ' + (item.kind === 'Trigger' ? '' : item.schema + '.') + item.name + ' on ' + session.profile.host + '?',
				{ modal: true, detail: item.kind === 'View' ? 'This replaces the shared FunQL source.' : 'This replaces server-side JavaScript for everyone on this instance.' }, 'Publish');
			return answer === 'Publish' && await canDispatch() && !session.stopped;
		} finally {
			if (session.asking === question) session.asking = undefined;
		}
	}

	function replied(session, task, data) {
		if (task.connecting && data.error) refusals.set(session.profile.id, data.error);
		sources?.refresh(session.profile.id);
		// A tab waits for its own statement.
		if (task.owner?.settle) return task.owner.settle(data);
		if (data.items) refreshTree();
		if (task.connecting) {
			connected(session, data, task.save);
			// The workbench opens it only where no tab is open yet.
			if (project && session.profile.engine === 'ozma' && data.items?.some(isMain)) void openMain(session.profile.id, true).catch(() => {});
			return;
		}
		if (task.refresh && data.items) return void (panelId && send(catalogMessage(session, false)));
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
	function connected(session, data, added) {
		const { wants } = session;
		if (data.error && recalled.has(session) && refusedLogin(data)) {
			void vault.forget(session.profile);
			// Asked again at once for a person who waits in the panel; an agent's request asks by itself.
			if (panelId && wants?.owner === panelId) return void again(session, wants);
		}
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
		if (typed.has(session)) void vault.keep(session.profile, typed.get(session));
		typed.delete(session);
		const asked = wants && (wants.owner === panelId ? wants.view === view : wants.reopen === panelId && wants.reopenView === view);
		// The objects of a project's new connection are in its tree now.
		if (asked && panel && project && added) {
			panel.dispose();
			publishCatalog();
		} else if (asked && panelId) show(session);
		else {
			publishCatalog();
			if (panelId) update();
		}
	}

	let mainOffered = false;
	// Home shows for a connection that has a main view, or can have one once it is connected.
	function offerMain() {
		const open = live().filter(session => session.profile.engine === 'ozma');
		const offered = !!ozma && (open.length ? open.some(session => session.catalog.some(isMain)) : profiles().some(p => p.engine === 'ozma'));
		if (offered === mainOffered) return;
		mainOffered = offered;
		void vscode.commands.executeCommand('setContext', 'rscode.databases.mainView', offered);
	}

	// The login of a profile by its id, connected if it is not. Without an id it is the Ozma connection used last.
	async function ozmaSession(id) {
		if (!await canDispatch()) return;
		const find = () => id ? live().find(session => session.profile.id === id) : focused('ozma');
		const session = find();
		if (session) return session;
		const profile = profiles().find(p => id ? p.id === id : p.engine === 'ozma');
		if (!profile) return void say.showInformationMessage('Connect an Ozma database first.');
		const reply = await connectSaved(profile.id);
		if (reply.error) say.showErrorMessage(profile.name + ': ' + reply.error);
		return find();
	}

	async function openMain(connection, startup = false) {
		const session = await ozmaSession(typeof connection === 'string' ? connection : undefined);
		if (!session) return;
		const item = session.catalog.find(isMain);
		if (!item) return void say.showInformationMessage(session.profile.name + ' has no main UserView (user.main).');
		await session.openUserView({ item, args: '{}', main: startup ? 'startup' : 'show' });
	}

	// The view of a tab whose connection ended.
	async function openView({ connection, schema, name, args }) {
		const session = await ozmaSession(connection);
		if (!session) return;
		const item = session.catalog.find(item => item.kind === 'View' && item.schema === schema && item.name === name);
		if (!item) return void say.showInformationMessage('The UserView ' + schema + '.' + name + ' no longer exists.');
		await session.openUserView({ item, args: JSON.stringify(args ?? {}) });
	}

	// The code of a view without loading the view. `target` is a row of the tree, or what the
	// workbench knows of a tab: { connection, schema, name }.
	async function editSource(target) {
		if (!await canDispatch()) return;
		const session = target?.session ?? live().find(session => session.profile.id === target?.connection);
		const wanted = target?.item ?? target;
		const index = session && !session.stopped ? session.catalog.findIndex(item => item.kind === 'View' && item.schema === wanted.schema && item.name === wanted.name) : -1;
		if (index < 0) return void say.showInformationMessage('This connection was closed. Connect again and refresh the list.');
		const item = session.catalog[index];
		// An open document keeps its edits and their revision, so what the server has now only goes to a clean one.
		const loaded = await once(session, { type: 'source', index });
		if (loaded.error) return say.showErrorMessage(loaded.error);
		const document = await sources.open(session.profile, item, { text: loaded.source, revision: loaded.revision });
		await vscode.window.showTextDocument(document, vscode.ViewColumn.Active);
		focus(session);
	}

	// The remembered password is gone, so this login asks for one and cannot come back here.
	async function again({ profile }, wants) {
		await vault.forget(profile);
		const outcome = await open(profile, { wants });
		if (outcome.session || panelId !== wants.owner) return;
		if (wants.home) send(outcome.error ? { type: 'error', error: outcome.error } : { type: 'cancelled' });
		else send({ type: 'connectError', error: outcome.error });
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
	function open(profile, { wants, agent, save, typedIn, secret } = {}) {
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
		refusals.delete(profile.id);
		sources?.refresh(profile.id);
		refreshTree();
		return attempt.promise = dial(profile, attempt, save, typedIn, secret).finally(() => {
			attempts.delete(profile.id);
			refreshTree();
			sources?.refresh(profile.id);
		});
	}

	// A connection of the project file that was never used on this computer.
	async function confirmConnection(profile) {
		const { engine, user, database, tls, username } = profile;
		// What the file is free to say comes last, after where the login goes.
		const answer = await say.showWarningMessage('Connect to ' + shownValue(profile.name) + ' for the first time?', { modal: true, detail: [
			'This project names a connection that was not used on this computer yet.', '',
			trees.labels[engine] + ': ' + (engine === 'ozma' ? shownAddress(profile.host) : ['sqlite', 'files'].includes(engine) ? shownValue(location(profile))
				: shownAddress(profile.host + ':' + profile.port, '/' + (database ?? ''))),
			engine === 'ozma' && user && 'Sign-in server: ' + shownAddress(database || 'account.ozma.io'),
			!['sqlite', 'files', 'ozma'].includes(engine) && !tls && 'The connection is not encrypted.',
			engine === 'ozma' && [profile.host, user && database].some(address => /^http:/i.test(address || '')) && 'The connection is not encrypted.',
			user && (engine === 'ozma' ? 'Client: ' : 'User: ') + shownValue(user),
			username && 'User: ' + shownValue(username),
		].filter(line => typeof line === 'string').join('\n') }, 'Connect');
		return answer === 'Connect';
	}

	// What came with the form is used instead of a remembered password, and is not asked again.
	async function dial(profile, attempt, save, typedIn, typedSecret) {
		const started = epoch;
		const kept = () => profiles().some(p => p.id === profile.id);
		const stored = kept();
		// A panel that closed takes its own question with it, unless an agent waits for the same answer.
		const wanted = () => started === epoch && allowed() && (attempt.agent || attempt.wants?.owner === panelId);
		// The one way to a login, so nothing that a project file names is reached before this.
		if (project && !approved(profile)) {
			if (stored && !await confirmConnection(profile)) return { cancelled: true };
			await approve(profile);
		}
		const saved = typedIn === undefined && !typedSecret ? await vault.get(profile) : undefined;
		let password = typedIn ?? saved ?? '';
		// Resolves to undefined when the person dismissed the input or the login is no longer wanted.
		const ask = async label => {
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
			return turn;
		};
		if (typedIn === undefined && saved === undefined && profile.engine !== 'sqlite' && (profile.user || profile.engine === 'ozma')) {
			password = await ask(profile.engine !== 'ozma' || profile.username ? 'Password' : profile.user ? 'Client Secret' : 'Access Token');
			const secret = password !== undefined && profile.username && profile.confidential ? typedSecret || await ask('Client Secret') : '';
			if (password === undefined || secret === undefined) return { cancelled: true };
			password = vaults.pack(profile, password, secret);
		}
		// A profile forgotten while its password was asked is not connected.
		if (!wanted() || !await canDispatch() || !wanted() || (stored && !kept())) return { cancelled: true };
		let name = sourceName(profile);
		const names = new Set([...sessions.values()].map(session => session.name));
		for (let n = 2; names.has(name); n++) name = sourceName(profile) + ' ' + n;
		// Each login owns its editor links, including a second login to the same saved profile.
		const session = sessionsOf.create(environment, { profile, password, name });
		session.wants = attempt.wants;
		if (saved !== undefined) recalled.add(session);
		else if (profile.remember && password) typed.set(session, password);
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
			const typed = message.id ? {} : credentials(profile, message);
			const outcome = await open(profile, { wants, ...typed, save: !message.id && (message.save === true || !!project) });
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
		let ready = await session.ready;
		if (ready.error && recalled.has(session)) {
			// Still remembered: the server was out of reach, and another password would not help.
			if (await vault.get(profile) !== undefined) return ready;
			const outcome = await open(profile, { agent: true });
			if (!outcome.session) return outcome;
			session = outcome.session;
			ready = await session.ready;
		}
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

	// What the person has open, by the names an agent uses.
	function looking() {
		const open = tabs?.active();
		const session = open && live().find(session => session.profile.id === open.profile.id);
		if (!session) return {};
		return { active: { source: session.id, ...(open.item && { object: objectTabs.nameOf(open.item) }) } };
	}

	// Chats of a database project have its databases from the start.
	function offerSources() {
		void vscode.commands.executeCommand('_isle.agents.projectSources', { sources: live().map(session => ({ ...source(session), key: vaults.addressOf(session.profile), place: location(session.profile) })) }).then(undefined, () => {});
	}

	async function agentRequest(request) {
		const { type } = request ?? {};
		if (!await canDispatch()) return type === 'sources' ? { sources: [], saved: [] } : failure('Trust this workspace to open databases.');
		if (type === 'sources') {
			return {
				sources: live().map(source),
				saved: offline().map(p => ({ id: p.id, name: sourceName(p), engine: dialectOf(p.engine), ...marked(p.production) })),
				...looking(),
			};
		}
		if (type === 'connect') return connectSaved(request.saved);
		// A person may measure a query of their own. An agent sees the plan, which does not run a slow query again.
		const measured = ({ source, text }) => sessions.has(source) && typeof text === 'string' && measures(text, dialectOf(sessions.get(source).profile.engine));
		if (['query', 'check', 'combine'].includes(type) && [request, ...Array.isArray(request.inputs) ? request.inputs : []].some(part => part && measured(part))) {
			return failure('EXPLAIN ANALYZE and ANALYZE run the query again. Use explain with the query alone.');
		}
		if (type === 'combine') return combine.run(request);
		if (work && ['open', 'save', 'source', 'change'].includes(type)) return work(request).catch(error => failure(error.message));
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
		// The page is not told anything by its markup, so this comes before all else.
		send({ type: 'setup', engines, project: !!project });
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
		if (['connect', 'forget', 'rename', 'production', 'remember'].includes(type)) {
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
			const document = item && profile.engine === 'ozma' && (mode === 'funql' || mode === 'javascript')
				? await openCode(session, item, { text, revision: message.revision, argumentsText: message.argumentsText })
				: await vscode.workspace.openTextDocument({ language, content: text });
			if (!await canDispatch() || panelId !== owner || session.stopped) return;
			await vscode.window.showTextDocument(document, vscode.ViewColumn.Beside);
		} else if (type === 'publish' && profile.engine === 'ozma' && ['View', 'Action', 'Trigger', 'Module'].includes(catalog[index]?.kind)) {
			const agreed = await confirmPublish(session, catalog[index]);
			if (session.stopped || owner !== panelId) return;
			if (agreed) session.request({ type, index, text, revision: message.revision }, owner);
			else send({ type: 'cancelled', session: session.id });
		} else if (type === 'query' && production(profile) && writable.includes(profile.engine) && typeof text === 'string' && refusal(text, profile.engine)) {
			await confirmWrite(session, { type, index, text, mode, argumentsText: message.argumentsText }, owner);
		} else if (['catalog', 'preview', 'source', 'query'].includes(type)) {
			session.request({ type, index, text, mode, argumentsText: message.argumentsText }, owner);
		}
	}

	// The panel's code of an object: the object's own document when it is what the server has, else a draft.
	async function openCode(session, item, { text, revision, argumentsText }) {
		const loaded = await once(session, { type: 'source', index: session.catalog.indexOf(item) });
		const draft = loaded.source !== text;
		return sources.open(session.profile, item, { text, revision: draft ? revision : loaded.revision, argumentsText, draft });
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
			if (answer === 'Forget') {
				await vault.forget(profile);
				await keep(profiles().filter(p => p.id !== id));
			}
			if (panelId === owner) home();
		} finally {
			if (asking === question) asking = undefined;
		}
	}

	// Rename, or set and remove the production mark or the remembered password.
	async function edit({ type, id }, owner) {
		const profile = profiles().find(p => p.id === id);
		if (!profile) return;
		const question = asking = {};
		try {
			let change = type === 'remember' ? { remember: !profile.remember } : { production: !profile.production };
			if (type === 'remember' && profile.remember) await vault.forget(profile);
			if (type === 'rename') {
				const name = projects.visible(await vscode.window.showInputBox({ prompt: 'Connection Name', value: profile.name }) ?? '').trim();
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

	// A draft about a UserView from its page, which knows its connection by the profile.
	async function askView({ connection, text } = {}) {
		const session = await ozmaSession(String(connection));
		if (session) await askAgent(session, text);
	}

	async function askAgent(session, text) {
		if (!session.loaded || typeof text !== 'string') return;
		// Driver messages inside the draft can name the server and the account.
		await vscode.commands.executeCommand('_isle.agents.askData', { source: source(session), text: scrub(text, session.profile, undefined, 6000) });
	}

	// `origin` is the profile id of the editor the draft comes from.
	function reveal(engine, draft, origin) {
		if (checking) return checking.then(() => reveal(engine, draft, origin));
		const owner = origin && live().find(session => session.profile.id === origin);
		if (origin && !owner) return vscode.window.showErrorMessage('This editor belongs to a connection that is closed. Connect it again to run or publish the code.');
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
		context.subscriptions.push(panel);
	}

	function register(id, handler) {
		context.subscriptions.push(vscode.commands.registerCommand(id, handler));
	}

	function openProject() {
		const folder = root();
		const queryFile = /\.(sql|funql)$/i;
		const sessionOf = profile => live().find(session => session.profile.id === profile.id);
		const connectProfile = async profile => {
			const reply = await connectSaved(profile.id);
			if (reply.error) say.showErrorMessage(profile.name + ': ' + reply.error);
			return reply;
		};
		const queryable = () => profiles().some(p => p.engine !== 'mongodb');

		tree = trees.create(vscode, {
			problem: project.problem, profiles, queryable, production,
			session: sessionOf, approved, location,
			connecting: profile => attempts.has(profile.id) || [...sessions.values()].some(s => s.profile.id === profile.id && !s.loaded),
			async queries() {
				const names = await readdir(path.join(folder, 'queries')).catch(() => []);
				return names.filter(name => queryFile.test(name)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
					.map(name => ({ name, uri: vscode.Uri.file(path.join(folder, 'queries', name)) }));
			},
			async describe(session, item) {
				const { items, error } = await session.agent().handle({ type: 'describe', source: session.id, items: [item] });
				return { columns: items?.[0].columns, error };
			},
		});
		const view = vscode.window.createTreeView('rscode.databases.project', { treeDataProvider: tree, showCollapseAll: true });

		tabs = objectTabs.create(vscode, {
			session: sessionOf, connect: profile => connectSaved(profile.id), allowed, production,
			writes: engine => writable.includes(engine),
			async confirm(session, text) {
				const answer = await say.showWarningMessage('Run a statement that changes ' + session.profile.name + '?', { modal: true,
					detail: (production(session.profile) ? 'This connection is marked as production.\n\n' : '') + excerpt(text) }, 'Run');
				return answer === 'Run' && await canDispatch() && !session.stopped;
			},
			askable: () => askable ??= Promise.resolve(vscode.commands.getCommands?.(false))
				.then(commands => commands?.includes('_isle.agents.askData') === true, () => false),
			ask: askAgent, openObject, newQuery: (session, text) => newQuery(session.profile, text),
		});

		// What a chat of the project can ask for besides reading.
		work = async request => {
			// Any extension can run this command, so a change is not taken from it: the workbench gives
			// what the person applied, once, for its ticket.
			const change = request.type === 'change' ? await vscode.commands.executeCommand('_isle.agents.takeChange', request.ticket) : undefined;
			if (request.type === 'change' && !change) return failure('This change was not approved.');
			const session = sessions.get((change ?? request).source);
			if (!session?.loaded) return failure('This data source is no longer connected. Add it again.');
			session.touch();
			const { item: wanted, text } = change ?? request;
			if (change?.type === 'refactor') {
				const edits = change.edits.map(({ item, text, revision }) => ({ index: session.catalog.indexOf(codeOf(session.catalog, item)), text, revision }));
				const reply = await once(session, { type: 'refactor', edits });
				// A session that ended meanwhile took the answer of the server with it.
				if (reply.error) return session.stopped ? { items: edits.map(() => ({ state: 'unknown' })) } : reply;
				return { items: reply.refactored.map(({ state }) => ({ state })) };
			}
			const code = request.type === 'source' || change?.type === 'publish';
			const item = wanted && (code ? codeOf(session.catalog, wanted) : findObject(session, wanted));
			if (wanted && !item) return failure('Unknown object ' + objectTabs.nameOf(wanted) + '. List the objects first.');
			if (request.type === 'open') {
				if (item) await openObject(session, item);
				return {};
			}
			if (request.type === 'save') return { name: await saveQuery(session.profile, String(request.name), String(text)) };
			if (request.type === 'source') {
				const { source: code, revision, error, hint } = await once(session, { type: 'source', index: session.catalog.indexOf(item) });
				return error ? { error, hint } : { text: code, revision };
			}
			if (change.type === 'publish') {
				const reply = await once(session, { type: 'publish', index: session.catalog.indexOf(item), text, revision: change.revision });
				return reply.error ? reply : {};
			}
			if (change.type !== 'apply' || !writable.includes(session.profile.engine)) return failure('This database cannot be changed with a statement.');
			const reply = await once(session, { type: 'query', text });
			if (reply.error) return { error: reply.error, hint: reply.hint };
			// The statement can have made or dropped a table.
			if (!session.pending) session.request({ type: 'catalog', refresh: true });
			return { affected: reply.result?.affected };
		};

		// Names from an agent, which knows an object by its schema and name only.
		function findObject(session, { schema, name }) {
			const order = ['Entity', 'Table', 'Collection', 'View', 'Action', 'Trigger', 'Module'];
			return session.catalog.filter(item => item.name === name && (!schema || item.schema === schema))
				.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))[0];
		}

		async function openObject(session, item) {
			const { engine } = session.profile;
			if (trees.hasColumns(engine, item.kind)) return tabs.object(session, item);
			if (item.kind === 'View') return session.openUserView({ item, args: '{}' });
			const index = session.catalog.findIndex(other => sameItem(other, item));
			const loaded = await once(session, { type: 'source', index });
			if (loaded.error) return say.showErrorMessage(loaded.error);
			const document = await sources.open(session.profile, item, { text: loaded.source, revision: loaded.revision });
			await vscode.window.showTextDocument(document, vscode.ViewColumn.Active);
		}

		// A new file each time: a query is never overwritten by another.
		async function newQuery(profile, text = '') {
			profile ??= profiles().find(p => p.engine !== 'mongodb');
			if (!profile) return say.showInformationMessage('Connect a database first.');
			return vscode.window.showTextDocument(vscode.Uri.file(path.join(folder, 'queries', await saveQuery(profile, 'Query 1', text))));
		}

		// Returns the name it got. A taken one is counted up.
		async function saveQuery(profile, wanted, text) {
			if (profile.engine === 'mongodb') throw Error('Queries of this database cannot be saved.');
			const extension = profile.engine === 'ozma' ? '.funql' : '.sql';
			const directory = path.join(folder, 'queries');
			await mkdir(directory, { recursive: true });
			if (!(await lstat(directory)).isDirectory()) throw Error('queries is not a folder of this project.');
			const base = wanted.replace(/\.(sql|funql)$/i, '').replace(/[\u0000-\u001f/\\:*?"<>|]+/g, ' ').replace(/^[. ]+|[. ]+$/g, '').slice(0, 80) || 'Query 1';
			const [, stem, number] = /^(.*?)(?: (\d{1,4}))?$/.exec(base);
			for (let n = Number(number ?? 1); ; n++) {
				const name = (n === 1 && !number ? stem : stem + ' ' + n) + extension;
				try { await writeFile(path.join(directory, name), text && text.trimEnd() + '\n', { flag: 'wx' }); } catch (error) {
					if (error.code === 'EEXIST') continue;
					throw error;
				}
				tree.refresh();
				return name;
			}
		}

		// FunQL belongs to Ozma, SQL to the other engines. With several, the choice is kept for the file.
		async function profileOf(document) {
			const ozmaFile = document.languageId === 'funql', link = sources?.link(document);
			if (link) return profiles().find(p => p.id === link.profile);
			const fitting = profiles().filter(p => p.engine !== 'mongodb' && (p.engine === 'ozma') === ozmaFile);
			if (fitting.length < 2) return fitting[0];
			const chosen = state.get('queryConnections', {}), key = document.uri.toString();
			const known = fitting.find(p => p.id === chosen[key]);
			if (known) return known;
			const pick = await vscode.window.showQuickPick(fitting.map(profile => ({ label: profile.name, description: location(profile), profile })), { placeHolder: 'Choose the database for this query' });
			if (pick) await state.update('queryConnections', { ...chosen, [key]: pick.profile.id });
			return pick?.profile;
		}

		register('rscode.databases.openObject', node => node?.session && !node.session.stopped ? openObject(node.session, node.item)
			: say.showInformationMessage('This connection was closed. Connect again and refresh the list.'));
		register('rscode.databases.connect', node => node?.profile && connectProfile(node.profile));
		register('rscode.databases.disconnect', async node => {
			const session = node?.session ?? live()[0];
			try { if (session && await session.disconnect()) session.stop('The database was disconnected.'); } catch (error) { say.showErrorMessage(error.message); }
		});
		register('rscode.databases.addConnection', () => {
			reveal();
			if (panel) send({ type: 'home', engines, project: !!project, form: true, profiles: roster().saved, sessions: roster().sessions });
		});
		register('rscode.databases.refreshTree', () => {
			tree.refresh(true);
			for (const session of live()) if (!session.pending) session.request({ type: 'catalog', refresh: true });
		});
		register('rscode.databases.openProjectFile', () => vscode.window.showTextDocument(vscode.Uri.file(path.join(folder, projects.marker))));
		register('rscode.databases.newQuery', node => newQuery(node?.profile, node?.type === 'object' && node.item
			? objectTabs.select(node.profile, node.item, 100) : ''));
		register('rscode.databases.runQuery', async () => {
			const editor = vscode.window.activeTextEditor;
			if (!editor) return;
			const { document, selection } = editor;
			const profile = await profileOf(document);
			if (!profile) return say.showInformationMessage('No connection of this project runs ' + (document.languageId === 'funql' ? 'FunQL.' : 'SQL.'));
			const text = selection.isEmpty ? statementAt(document.getText(), document.offsetAt(selection.active), dialectOf(profile.engine)) : document.getText(selection);
			if (!text.trim()) return say.showInformationMessage('Write a query first.');
			return tabs.results(profile, document.uri.fsPath, text);
		});
		const watcher = vscode.workspace.createFileSystemWatcher?.(new vscode.RelativePattern(folder, 'queries/*'));
		watcher?.onDidCreate(() => tree.refresh());
		watcher?.onDidDelete(() => tree.refresh());
		context.subscriptions.push(view, { dispose: () => tabs.close() }, ...watcher ? [watcher] : []);
		if (project.problem) say.showErrorMessage(project.problem);
		void start();
	}

	// Connects what the person connected before and needs no question, so that a project opens ready. The rest waits for a click.
	async function start() {
		try { await startSaved(); } finally {
			starting = false;
			for (const { id } of profiles()) sources?.refresh(id);
		}
	}

	async function startSaved() {
		if (!await canDispatch()) return;
		const saved = profiles().filter(p => engines.includes(p.engine)).sort((a, b) => (b.used ?? 0) - (a.used ?? 0));
		if (!saved.length && !project.problem) return reveal();
		for (const profile of saved.slice(0, sessionLimit)) {
			if (!approved(profile)) continue;
			const silent = ['sqlite', 'files'].includes(profile.engine) || (profile.engine !== 'ozma' && !profile.user) || await vault.get(profile) !== undefined;
			if (silent) void connectSaved(profile.id);
		}
	}

	context.subscriptions.push({ dispose: stopAll });
	register('_isle.databases.checkTrust', () => verifyTrust());
	register('_isle.databases.agent', agentRequest);
	const views = () => [...sessions.values()].flatMap(session => [...session.userViews]);
	if (ozma) register('_isle.databases.openCode', uri => uri?.path && sources.reconnect(vscode.Uri.from(uri)));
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
	if (ozma) register('rscode.databases.openMain', connection => openMain(connection));
	if (ozma) register('rscode.databases.editSource', editSource);
	if (ozma) register('rscode.databases.openView', openView);
	if (ozma) register('_isle.databases.askView', askView);
	if (project) {
		openProject();
		offerMain();
	}
	if (!standalone) register('rscode.databases.open', engine => reveal(engine === 'ozma' ? engine : undefined));
	else register('rscode.ozma.open', () => reveal('ozma'));
	if (!standalone) register('rscode.databases.openData', revealData);
	if (ozma) register(standalone ? 'rscode.ozma.fromEditor' : 'rscode.databases.ozmaEditor', () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor) return;
		const { document, selection } = editor;
		const mode = ['javascript', 'javascriptreact'].includes(document.languageId) ? 'javascript'
			: document.languageId === 'sql' ? 'sql' : 'funql';
		const link = sources.link(document);
		const owner = link && live().find(session => session.profile.id === link.profile);
		const index = owner && selection.isEmpty ? owner.catalog.findIndex(item => sameItem(item, link.item)) : -1;
		reveal('ozma', {
			mode, index, text: document.getText(selection.isEmpty ? undefined : selection),
			...(index >= 0 && { revision: link.revision, argumentsText: link.argumentsText }),
		}, link?.profile);
	});
}

module.exports = { activate };
