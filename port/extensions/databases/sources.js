'use strict';

// The code of an Ozma server as files of a scheme of its own: one document per object, clean until edited,
// and a save publishes it. A document outlives its connection and the extension host, so what it was read
// from (the connection, the object, the revision) is kept in the workspace state under its URI.

// Also in native/crates/app/src/workbench/auto_save.rs.
const scheme = 'islecode-ozma';
const folders = { View: 'UserViews', Action: 'Actions', Trigger: 'Triggers', Module: 'Modules' };
const storeKey = 'ozmaSources', storeLimit = 500;
const kept = 'Your changes are kept in the editor.';

const languageOf = kind => kind === 'View' ? 'funql' : 'javascript';
// A name is one segment of a path; `.` and `..` are no names.
const segment = name => String(name).replace(/[\u0000-\u001f\\/?#%:*"<>|]+/g, '_').replace(/^\.+$/, '_') || '_';

function pathOf(profile, item, suffix) {
	// The path of a module has folders and mostly its extension.
	const names = item.kind === 'Module' ? String(item.name).split('/').filter(Boolean) : [item.name];
	const extension = item.kind === 'View' ? '.funql' : item.kind === 'Module' ? '.mjs' : '.js';
	const last = names.pop() ?? '_';
	const base = last.toLowerCase().endsWith(extension) ? last.slice(0, -extension.length) : last;
	return ['', profile.name || profile.host, folders[item.kind], item.schema, ...names, base + suffix + extension].map((name, index) => index ? segment(name) : '').join('/');
}

// `host`: { vscode, state, plain, sameItem, allowed,
// session(profileId), connection(profileId), connect(profileId), once(session, message), confirm(session, item) }
function create(host) {
	const { vscode, state, sameItem } = host;
	// By URI: { profile, name, item, revision, argumentsText, draft }, and in memory only `tab`, the UserView tab of a draft.
	const links = new Map(Object.entries(state.get(storeKey) ?? {}));
	// By URI: the last text read, with its `revision` when it is the server's. A `fresh` one answers one read
	// without asking the server again.
	const texts = new Map();
	const writing = new Set(), automatic = new Set();
	// Restored documents that asked for their text and did not get it, by URI.
	const waiting = new Map();
	const changed = new vscode.EventEmitter();
	const encoder = new TextEncoder(), decoder = new TextDecoder();

	function store() {
		const open = new Set(vscode.workspace.textDocuments.map(document => document.uri.toString()));
		for (const key of links.keys()) {
			if (links.size <= storeLimit) break;
			if (!open.has(key)) links.delete(key);
		}
		// Nobody waits for it: a save that did would wait for a host that waits for the save.
		void state.update(storeKey, Object.fromEntries([...links].map(([key, { tab, ...link }]) => [key, link])));
	}

	const refuse = (kind, message) => vscode.FileSystemError[kind](host.plain(message));
	const find = uri => vscode.workspace.textDocuments.find(document => document.uri.toString() === uri && !document.isClosed);
	const linkOf = document => document.uri?.scheme === scheme ? links.get(document.uri.toString()) : undefined;

	// The text of a document is what was read, so its edits start from that revision.
	function rebase(document) {
		const key = document.uri.toString(), link = links.get(key), read = texts.get(key);
		if (!link || !read?.revision || document.isDirty || link.revision === read.revision || document.getText() !== read.text) return;
		link.revision = read.revision;
		store();
	}

	function connected(link) {
		const session = host.session(link.profile);
		if (!session) throw refuse('Unavailable', 'Connect ' + link.name + ' to reach this code. ' + kept);
		const index = session.catalog.findIndex(item => sameItem(item, link.item));
		if (index < 0) throw refuse('Unavailable', 'This object is not on the server any more. ' + kept);
		return { session, index };
	}

	// Why a document has no text. `Unavailable` keeps its tab waiting, anything else is shown with a retry.
	function absent(link) {
		const { connecting, error } = host.connection(link.profile);
		if (connecting) return refuse('Unavailable', 'Connecting to ' + link.name + '...');
		return new vscode.FileSystemError(host.plain(error ? 'Could not connect to ' + link.name + '. ' + error : link.name + ' is not connected.'));
	}

	// The state of a connection changed: the documents that wait for it read again.
	function refresh(profile) {
		const uris = [...waiting].filter(([key]) => links.get(key)?.profile === profile).map(([key, uri]) => (waiting.delete(key), uri));
		if (uris.length) changed.fire(uris.map(uri => ({ type: vscode.FileChangeType.Changed, uri })));
	}

	// The retry of a document without its text.
	async function reconnect(uri) {
		const key = uri.toString(), link = links.get(key);
		if (!link) return;
		waiting.set(key, uri);
		if (!host.session(link.profile)) await host.connect(link.profile);
		refresh(link.profile);
	}

	// What the server has now. A document with edits keeps the revision they started from.
	function learn(key, text, revision, fresh = false) {
		const before = texts.get(key);
		texts.set(key, { text, revision, fresh, time: before?.text === text ? before.time : Date.now() });
		const document = find(key);
		if (document) rebase(document);
		else {
			links.get(key).revision = revision;
			store();
		}
		return before;
	}

	const provider = {
		onDidChangeFile: changed.event,
		watch: () => ({ dispose() {} }),
		stat(uri) {
			const key = uri.toString(), read = texts.get(key);
			if (!links.has(key)) throw vscode.FileSystemError.FileNotFound(uri);
			return { type: vscode.FileType.File, ctime: 0, mtime: read?.time ?? 0, size: read ? Buffer.byteLength(read.text) : 0 };
		},
		readDirectory: () => [],
		async readFile(uri) {
			const key = uri.toString(), link = links.get(key);
			if (!link) throw vscode.FileSystemError.FileNotFound(uri);
			const read = texts.get(key);
			if (read?.fresh || read && link.draft) {
				read.fresh = false;
				return encoder.encode(read.text);
			}
			// Without the server the text it had last is still what the edits can go back to.
			const last = error => {
				if (read) return encoder.encode(read.text);
				waiting.set(key, uri);
				throw error;
			};
			const session = host.session(link.profile);
			if (!session) return last(absent(link));
			const index = session.catalog.findIndex(item => sameItem(item, link.item));
			if (index < 0) return last(new vscode.FileSystemError('This object is not on the server any more.'));
			if (session.pending) return last(refuse('Unavailable', 'Waiting for ' + link.name + '...'));
			const loaded = await host.once(session, { type: 'source', index });
			if (loaded.error) return last(new vscode.FileSystemError(host.plain(loaded.error)));
			waiting.delete(key);
			learn(key, loaded.source, loaded.revision);
			return encoder.encode(loaded.source);
		},
		async writeFile(uri, content) {
			const key = uri.toString(), link = links.get(key), text = decoder.decode(content);
			if (!link) throw refuse('NoPermissions', 'This document is not linked to an object of a server. Use Save As. ' + kept);
			const read = texts.get(key);
			if (read?.revision && read.text === text && link.revision === read.revision) return;
			// Publishing changes the code for everyone, so only the person's own save does it.
			if (automatic.delete(key)) throw refuse('Unavailable', 'Auto save does not publish code. Save the document yourself. ' + kept);
			if (writing.has(key)) throw refuse('Unavailable', 'This code is being published. ' + kept);
			writing.add(key);
			try {
				if (!host.allowed()) throw refuse('NoPermissions', 'Trust this workspace to publish. ' + kept);
				const { session } = connected(link);
				if (session.pending || session.asking) throw refuse('Unavailable', 'Another request is still running on this connection. Try again in a moment. ' + kept);
				if (!await host.confirm(session, link.item)) throw refuse('Unavailable', 'Not published. ' + kept);
				// The catalog can have changed behind the question.
				const { session: current, index } = connected(link);
				if (current !== session) throw refuse('Unavailable', 'The connection changed. Try again. ' + kept);
				const reply = await host.once(session, { type: 'publish', index, text, revision: link.revision });
				if (reply.error) throw refuse('Unavailable', reply.error + ' ' + kept);
				link.revision = reply.revision;
				texts.set(key, { text, revision: reply.revision, time: Date.now() });
				store();
			} finally {
				writing.delete(key);
			}
		},
		createDirectory() { throw refuse('NoPermissions', 'Create objects on the server.'); },
		delete() { throw refuse('NoPermissions', 'Delete objects on the server.'); },
		rename() { throw refuse('NoPermissions', 'Rename objects on the server.'); },
	};

	function uriFor(profile, item, suffix) {
		for (let n = 1; ; n++) {
			const uri = vscode.Uri.from({ scheme, path: pathOf(profile, item, suffix + (n > 1 ? ' ' + n : '')) });
			if (!links.has(uri.toString())) return uri;
		}
	}

	// The document of an object. `tab` asks for that of a UserView tab's own text, which the server does not have.
	async function open(profile, item, { text, revision, argumentsText, draft = false, tab }) {
		const known = [...links].find(([key, link]) => link.profile === profile.id && sameItem(link.item, item)
			&& (draft ? link.draft && link.tab === tab && (tab ? find(key) : find(key)?.getText() === text) : !link.draft));
		const uri = known ? vscode.Uri.parse(known[0]) : uriFor(profile, item, draft ? ' (Draft)' : '');
		const key = uri.toString();
		if (!known) links.set(key, { profile: profile.id, name: profile.name || profile.host, item: { ...item }, revision, ...draft && { draft, tab } });
		const link = links.get(key);
		if (argumentsText !== undefined) link.argumentsText = argumentsText;
		if (!draft) {
			const before = learn(key, text, revision, true);
			if (before && before.text !== text && find(key)) changed.fire([{ type: vscode.FileChangeType.Changed, uri }]);
		} else if (!known) texts.set(key, { text, time: Date.now() });
		store();
		const document = find(key) ?? await vscode.workspace.openTextDocument(uri);
		return document.languageId === languageOf(item.kind) ? document : await vscode.languages.setTextDocumentLanguage(document, languageOf(item.kind));
	}

	// The panel or an agent published an object that can be open here.
	function published(profile, item, from, revision, text) {
		for (const [key, link] of links) {
			if (link.profile !== profile.id || !sameItem(link.item, item) || writing.has(key)) continue;
			const document = find(key), same = document?.getText() === text;
			if (link.draft && !same) continue;
			texts.set(key, { text, revision, fresh: !document?.isDirty, time: Date.now() });
			if (same && link.revision === from) link.revision = revision;
			if (!document) link.revision = revision;
			else if (!document.isDirty) changed.fire([{ type: vscode.FileChangeType.Changed, uri: document.uri }]);
			// Its text is the server's now, so this write only makes it clean.
			else if (same && link.revision === revision) void document.save();
		}
		store();
	}

	const subscriptions = [changed,
		vscode.workspace.registerFileSystemProvider(scheme, provider, { isCaseSensitive: true }),
		vscode.workspace.onDidOpenTextDocument(document => document.uri.scheme === scheme && rebase(document)),
		vscode.workspace.onDidChangeTextDocument(({ document }) => document.uri.scheme === scheme && !document.isDirty && rebase(document)),
		vscode.workspace.onWillSaveTextDocument(({ document, reason }) => {
			if (document.uri.scheme !== scheme) return;
			if (reason === vscode.TextDocumentSaveReason.Manual) automatic.delete(document.uri.toString());
			else automatic.add(document.uri.toString());
		}),
		vscode.workspace.onDidCloseTextDocument(({ uri }) => {
			const key = uri.toString();
			// A new language closes and opens the document.
			if (uri.scheme !== scheme || find(key)) return;
			texts.delete(key);
			if (links.get(key)?.draft && links.delete(key)) store();
		}),
	];
	return { open, link: linkOf, published, refresh, reconnect, provider, dispose: () => subscriptions.forEach(item => item?.dispose?.()) };
}

module.exports = { create, pathOf };
