'use strict';
// HTTP Requests: .http and .rest files sent from the editor. Nothing is sent without the person asking.
const path = require('path');
const { parse, requestAt, label } = require('./lib/parser');
const { Resolver, placeholders, isSecretName, mask, MASK } = require('./lib/variables');
const files = require('./lib/files');
const git = require('../agent-workspace/lib/git');
const { prepare } = require('./lib/prepare');
const { send } = require('./lib/client');
const render = require('./lib/render');
const { toCurl, toHttp } = require('./lib/curl');
const { History } = require('./lib/history');
const language = require('./lib/language');
const { notify } = require('../agent-workspace/lib/notify');

const HTTP = 'http';
const RESPONSE = 'http-response';
const SCHEME = 'islecode-http-response';
const MAX_DOCUMENT = 2 * 1024 * 1024;
const ENVIRONMENT = 'rscode.http.environment';
const NEW_REQUEST = '### \nGET https://example.com/\nAccept: application/json\n';

const CMD = name => `rscode.http.${name}`;
const isHttp = document => document?.languageId === HTTP;

const parsed = new WeakMap();
function parseDocument(document) {
	const cached = parsed.get(document);
	if (cached?.version === document.version) {
		return cached.result;
	}
	const text = document.getText();
	const result = parse(text.length > MAX_DOCUMENT ? '' : text);
	parsed.set(document, { version: document.version, result });
	return result;
}

const requestKey = (document, request) => `${document.uri.toString()}\n${request.name ?? `${request.method} ${request.url}`}`;

exports.activate = (context, vscode = require('vscode')) => {
	git.configure(vscode.workspace.getConfiguration('git').inspect?.('path')?.globalValue);
	const roots = () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
	// Where the document's relative paths start.
	const directoryOf = document => (document.uri.scheme === 'file' ? path.dirname(document.uri.fsPath) : roots()[0]);
	const tell = (level, message, options, ...items) => notify(vscode.window, level, message, options, ...items);
	const history = new History();
	// Request key -> { controller, id }.
	const running = new Map();
	// Document -> request name -> its last response, for {{name.response…}}.
	const responses = new Map();
	const lensesChanged = new vscode.EventEmitter();
	const contentChanged = new vscode.EventEmitter();
	const diagnostics = vscode.languages.createDiagnosticCollection('http');
	const warned = new Set();
	const disposables = context.subscriptions;

	const environments = document => {
		const directory = directoryOf(document);
		return directory && vscode.workspace.isTrusted
			? files.loadEnvironments(directory, roots())
			: { names: [], values: () => new Map(), privateFiles: [], errors: [] };
	};

	// The chosen environment, else `dev`, else the first.
	const environmentOf = names => {
		const chosen = context.workspaceState.get(ENVIRONMENT);
		if (chosen !== undefined) {
			return chosen;
		}
		return names.includes('dev') ? 'dev' : names[0] ?? '';
	};

	function resolverFor(document, model, line, loaded = environments(document)) {
		const directory = directoryOf(document);
		return new Resolver({
			file: model.variables,
			line,
			environment: loaded.values(environmentOf(loaded.names)),
			responses: responses.get(document.uri.toString()) ?? new Map(),
			requestNames: new Set(model.requests.map(request => request.name).filter(Boolean)),
			dotenv: name => (directory && vscode.workspace.isTrusted ? files.dotenv(directory, roots(), name) : undefined),
			now: Date.now,
		});
	}

	async function warnPrivate(privateFiles) {
		for (const file of privateFiles) {
			if (warned.has(file)) {
				continue;
			}
			warned.add(file);
			const state = await files.gitState(file);
			if (state === 'tracked') {
				void tell('Warning', `${files.PRIVATE_ENV_FILE} is committed to Git. Remove it from the index and rotate the secrets it holds.`);
			} else if (state === 'unignored') {
				const answer = await tell('Warning', `${files.PRIVATE_ENV_FILE} is not ignored by Git and can be committed with its secrets.`, undefined, 'Add to .gitignore');
				if (answer) {
					try {
						files.addToGitignore(file, roots());
					} catch (error) {
						void tell('Error', error.message);
					}
				}
			}
		}
	}

	function check(document) {
		if (!isHttp(document)) {
			return;
		}
		if (document.getText().length > MAX_DOCUMENT) {
			diagnostics.set(document.uri, [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 0), 'The file is larger than 2 MB: requests in it are not read.', vscode.DiagnosticSeverity.Warning)]);
			return;
		}
		const model = parseDocument(document);
		const loaded = environments(document);
		void warnPrivate(loaded.privateFiles);
		const found = language.problems(model, vscode.workspace.isTrusted ? line => resolverFor(document, model, line, loaded) : undefined);
		const environment = environmentOf(loaded.names);
		if (loaded.names.length && environment && !loaded.names.includes(environment)) {
			found.push({ line: 0, start: 0, end: model.lines[0].length, message: `Environment ${environment} is not defined in ${files.ENV_FILE}.`, severity: 'warning' });
		}
		for (const message of loaded.errors) {
			found.push({ line: 0, start: 0, end: model.lines[0].length, message, severity: 'error' });
		}
		const severity = { error: vscode.DiagnosticSeverity.Error, warning: vscode.DiagnosticSeverity.Warning, information: vscode.DiagnosticSeverity.Information };
		diagnostics.set(document.uri, found.map(item => Object.assign(new vscode.Diagnostic(new vscode.Range(item.line, item.start, item.line, item.end), item.message, severity[item.severity]), { source: 'http' })));
	}

	const timers = new Map();
	const checkSoon = document => {
		if (isHttp(document)) {
			clearTimeout(timers.get(document));
			timers.set(document, setTimeout(() => {
				timers.delete(document);
				check(document);
			}, 300));
		}
	};
	const refreshAll = () => {
		lensesChanged.fire();
		vscode.workspace.textDocuments.forEach(checkSoon);
	};

	// The document and request a command was run on: a code lens passes them, a key uses the cursor.
	async function target(uri, line) {
		const editor = vscode.window.activeTextEditor;
		const document = uri ? await vscode.workspace.openTextDocument(uri) : editor?.document;
		if (!isHttp(document)) {
			void tell('Information', 'Open an .http file and place the cursor in a request.');
			return;
		}
		const model = parseDocument(document);
		const request = requestAt(model, line ?? editor.selection.active.line);
		if (!request) {
			void tell('Information', 'There is no request in this file.');
			return;
		}
		return { document, model, request };
	}

	async function trusted() {
		if (vscode.workspace.isTrusted) {
			return true;
		}
		const answer = await tell('Warning', 'Requests are not sent from an untrusted workspace: its files choose what is sent and where.', undefined, 'Manage Workspace Trust');
		if (answer) {
			await vscode.commands.executeCommand('workbench.trust.manage');
		}
		return false;
	}

	async function prepared(document, model, request) {
		const directory = directoryOf(document);
		const loaded = environments(document);
		const resolver = resolverFor(document, model, request.line, loaded);
		const result = await prepare(request, resolver, {
			directory: directory ?? path.sep,
			roots: roots(),
			confirmOutside: async (file, named) => {
				const send = 'Send File';
				const detail = [...(named === file ? [file] : [named, `Is a link to ${file}`]), 'Its contents go to the server of this request.'];
				return await tell('Warning', 'Send a file from outside the workspace?', { modal: true, detail }, send) === send;
			},
		});
		return { ...result, environment: loaded.names.length ? environmentOf(loaded.names) : '' };
	}

	const responseUri = entry => vscode.Uri.from({ scheme: SCHEME, path: `/${entry.exchange.title}.${RESPONSE}`, query: `id=${entry.id}` });
	const entryOf = uri => history.get(Number(/(?:^|&)id=(\d+)/.exec(uri.query)?.[1]));

	async function show(entry) {
		const source = vscode.window.activeTextEditor;
		const document = await vscode.workspace.openTextDocument(responseUri(entry));
		await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, preview: true });
		// IsleCode makes the response's group active despite preserveFocus: typing must stay in the request.
		if (isHttp(source?.document) && vscode.window.activeTextEditor?.document === document) {
			await vscode.window.showTextDocument(source.document, { viewColumn: source.viewColumn });
		}
	}

	async function sendRequest(uri, line) {
		const found = await target(uri, line);
		if (!found || !await trusted()) {
			return;
		}
		const { document, model, request } = found;
		const key = requestKey(document, request);
		const previous = running.get(key);
		if (previous) {
			previous.replaced = true;
			previous.controller.abort();
		}

		const exchange = {
			title: label(request).replace(/[\\/?#%:*"<>|\s]+/g, ' ').trim().slice(0, 60) || 'response',
			request: { method: request.method, url: request.url },
			secrets: [],
			running: true,
			chunks: [],
		};
		if (request.settings.noLog) {
			history.entries = history.entries.filter(item => item.key !== key);
		}
		const entry = history.add(key, exchange);
		const flight = { controller: new AbortController(), id: entry.id };
		running.set(key, flight);
		void vscode.commands.executeCommand('setContext', 'rscode.http.running', true);
		lensesChanged.fire();

		let shown;
		let pending;
		const update = () => {
			clearTimeout(pending);
			pending = undefined;
			if (exchange.running) {
				exchange.body = Buffer.concat(exchange.chunks);
			}
			contentChanged.fire(responseUri(entry));
		};
		// A long stream redraws less often: each redraw writes the whole document.
		const updateSoon = () => {
			pending ??= setTimeout(update, Math.max(150, (exchange.size ?? 0) / 4096));
		};
		const reveal = () => (shown ??= show(entry));
		// A quick answer opens once, complete; a slow one shows that it is on its way.
		const slow = setTimeout(reveal, 700);
		try {
			const made = await prepared(document, model, request);
			const config = vscode.workspace.getConfiguration('rscode.http');
			exchange.request = { method: made.method, url: made.url.href };
			exchange.secrets = made.secrets;
			exchange.environment = made.environment;
			const seconds = Number(config.get('timeoutSeconds'));
			const megabytes = Number(config.get('maxResponseSizeMB'));
			const result = await send(made, {
				insecure: request.settings.insecure,
				followRedirects: !request.settings.noRedirect,
				timeoutMs: request.settings.timeoutMs ?? (seconds > 0 ? seconds * 1000 : 30_000),
				maxBytes: (megabytes > 0 ? Math.min(megabytes, 100) : 10) * 1024 * 1024,
				secrets: made.secrets,
				signal: flight.controller.signal,
				onHead: head => {
					exchange.head = head;
					exchange.decoded = false;
					if (/^(text\/event-stream|application\/(x-ndjson|stream\+json|jsonl))/i.test(render.headerValue(head.headers, 'content-type') ?? '')) {
						exchange.live = true;
						void reveal().then(update);
					}
				},
				onData: chunk => {
					exchange.chunks.push(chunk);
					exchange.size = (exchange.size ?? 0) + chunk.length;
					if (exchange.live || shown) {
						updateSoon();
					}
				},
			});
			Object.assign(exchange, { head: result, body: result.body, truncated: result.truncated, interrupted: result.interrupted, decoded: result.decoded, wireSize: result.wireSize, totalMs: result.totalMs });
			if (request.name) {
				const key = document.uri.toString();
				const byName = responses.get(key) ?? new Map();
				let text;
				byName.set(request.name, { headers: result.headers, body: () => (text ??= render.decodeText(render.headerValue(result.headers, 'content-type'), result.body)) });
				responses.set(key, byName);
				checkSoon(document);
			}
		} catch (error) {
			exchange.error = error.message;
		} finally {
			clearTimeout(slow);
			exchange.running = false;
			exchange.chunks = undefined;
			// A newer send of the same request has taken its place.
			if (running.get(key) === flight) {
				running.delete(key);
			}
			void vscode.commands.executeCommand('setContext', 'rscode.http.running', running.size > 0);
			lensesChanged.fire();
		}
		if (!flight.replaced || shown) {
			if (!flight.replaced) {
				await reveal();
			}
			update();
		}
	}

	const cancel = async (uri, line) => {
		let flights = [...running.values()];
		if (uri?.scheme === SCHEME) {
			uri = entryOf(uri)?.id ?? -1;
		}
		const editor = vscode.window.activeTextEditor;
		if (typeof uri === 'number') {
			flights = flights.filter(flight => flight.id === uri);
		} else if (uri || isHttp(editor?.document)) {
			const found = await target(uri, line);
			const own = found && running.get(requestKey(found.document, found.request));
			flights = own ? [own] : flights;
		}
		for (const flight of flights) {
			flight.controller.abort();
		}
	};

	async function copyCurl(uri, line) {
		const found = await target(uri, line);
		if (!found || !await trusted()) {
			return;
		}
		try {
			const made = await prepared(found.document, found.model, found.request);
			await vscode.env.clipboard.writeText(toCurl(made, found.request.settings));
			vscode.window.setStatusBarMessage(made.secrets.length ? 'Copied as cURL, with its secret values' : 'Copied as cURL', 4000);
		} catch (error) {
			void tell('Error', error.message);
		}
	}

	async function selectEnvironment() {
		const document = vscode.window.activeTextEditor?.document;
		const loaded = document ? environments(document) : { names: [] };
		if (!loaded.names.length) {
			void tell('Information', `No environments. Define them in ${files.ENV_FILE} beside the .http file: {"dev": {"host": "localhost:8080"}}.`);
			return;
		}
		const current = environmentOf(loaded.names);
		const items = [...loaded.names, ''].map(name => ({ label: name || 'No Environment', description: name === current ? 'current' : undefined, name }));
		const picked = await vscode.window.showQuickPick(items, { title: 'Select Environment', placeHolder: 'Environment for requests in this workspace' });
		if (picked) {
			await context.workspaceState.update(ENVIRONMENT, picked.name);
			refreshAll();
		}
	}

	async function open(text) {
		const editor = vscode.window.activeTextEditor;
		let target = editor;
		let start = 0;
		if (isHttp(editor?.document)) {
			const document = editor.document;
			const current = document.getText();
			const gap = !current ? '' : current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
			const block = `${gap}${text.startsWith('###') ? '' : '###\n'}${text}`;
			start = document.lineCount - 1;
			await editor.edit(edit => edit.insert(document.positionAt(current.length), block));
		} else {
			const document = await vscode.workspace.openTextDocument({ language: HTTP, content: text });
			target = await vscode.window.showTextDocument(document);
		}
		const request = parseDocument(target.document).requests.findLast(item => item.line >= start) ?? parseDocument(target.document).requests[0];
		if (request) {
			const line = target.document.lineAt(request.line).text;
			const from = line.indexOf(' ') + 1;
			target.selection = new vscode.Selection(request.line, from, request.line, line.length);
			target.revealRange(new vscode.Range(request.line, 0, request.line, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
		}
	}

	async function pasteCurl() {
		let text = await vscode.env.clipboard.readText();
		if (!/^\s*(\$\s+)?curl(\.exe)?\s/.test(text)) {
			text = await vscode.window.showInputBox({ title: 'Paste cURL as HTTP Request', prompt: 'The clipboard holds no cURL command. Paste one here.', ignoreFocusOut: true });
		}
		if (!text) {
			return;
		}
		try {
			await open(toHttp(text));
		} catch (error) {
			void tell('Error', error.message);
		}
	}

	// A code lens passes the entry's id, a title button the document's URI.
	const entryFor = argument => (typeof argument === 'number' ? history.get(argument) : argument && entryOf(argument));

	async function compare(argument) {
		const entry = entryFor(argument);
		const id = entry?.id;
		const earlier = entry && history.of(entry.key).filter(item => item.id < id && !item.exchange.running).pop();
		if (!earlier) {
			void tell('Information', 'There is no earlier response of this request.');
			return;
		}
		await vscode.commands.executeCommand('vscode.diff', responseUri(earlier), responseUri(entry), `${entry.exchange.title}: Previous ↔ Current`, { viewColumn: vscode.ViewColumn.Active });
	}

	async function saveBody(argument) {
		const exchange = entryFor(argument)?.exchange;
		if (!exchange?.body?.length) {
			void tell('Information', 'This response has no body.');
			return;
		}
		const headers = exchange.head.headers;
		const named = /filename="?([^";]+)"?/i.exec(render.headerValue(headers, 'content-disposition') ?? '')?.[1];
		const subtype = /^[^/]+\/(?:[^;+]*\+)?([A-Za-z0-9]+)/.exec(render.headerValue(headers, 'content-type') ?? '')?.[1];
		const extension = { plain: 'txt', javascript: 'js', jpeg: 'jpg', 'octet': 'bin' }[subtype] ?? subtype ?? 'bin';
		// The server names the file: only its last part is taken.
		const name = named ? path.basename(named.replace(/\\/g, '/')).replace(/^\.+/, '') : '';
		const folder = roots()[0];
		const file = name || `response.${extension}`;
		const destination = await vscode.window.showSaveDialog({ title: 'Save Body', defaultUri: folder ? vscode.Uri.file(path.join(folder, file)) : undefined });
		if (destination) {
			await vscode.workspace.fs.writeFile(destination, exchange.body);
		}
	}

	async function copyBody(argument) {
		const exchange = entryFor(argument)?.exchange;
		if (exchange?.body?.length) {
			await vscode.env.clipboard.writeText(render.decodeText(render.headerValue(exchange.head.headers, 'content-type'), exchange.body));
			vscode.window.setStatusBarMessage('Copied the response body', 3000);
		}
	}

	const rendered = uri => {
		const entry = entryOf(uri);
		return entry ? render.render(entry.exchange) : { text: 'This response is no longer kept. Send the request again.\n' };
	};

	const lens = (line, title, command, ...args) => new vscode.CodeLens(new vscode.Range(line, 0, line, 0), { title, command: command ? CMD(command) : '', arguments: args });
	const selector = { language: HTTP };

	disposables.push(
		lensesChanged,
		contentChanged,
		diagnostics,
		{ dispose: () => { running.forEach(flight => flight.controller.abort()); timers.forEach(clearTimeout); } },
		vscode.commands.registerCommand(CMD('send'), sendRequest),
		vscode.commands.registerCommand(CMD('cancel'), cancel),
		vscode.commands.registerCommand(CMD('copyCurl'), copyCurl),
		vscode.commands.registerCommand(CMD('selectEnvironment'), selectEnvironment),
		vscode.commands.registerCommand(CMD('newRequest'), () => open(NEW_REQUEST)),
		vscode.commands.registerCommand(CMD('pasteCurl'), pasteCurl),
		vscode.commands.registerCommand(CMD('compare'), compare),
		vscode.commands.registerCommand(CMD('saveBody'), saveBody),
		vscode.commands.registerCommand(CMD('copyBody'), copyBody),

		vscode.workspace.registerTextDocumentContentProvider(SCHEME, { onDidChange: contentChanged.event, provideTextDocumentContent: uri => rendered(uri).text }),

		vscode.languages.registerCodeLensProvider(selector, {
			onDidChangeCodeLenses: lensesChanged.event,
			provideCodeLenses: document => {
				const loaded = environments(document);
				const environment = loaded.names.length ? environmentOf(loaded.names) || 'No Environment' : '';
				return parseDocument(document).requests.flatMap(request => {
					const sending = running.has(requestKey(document, request));
					const lenses = [
						sending ? lens(request.line, '$(debug-stop) Cancel Request', 'cancel', document.uri, request.line) : lens(request.line, '$(play) Send Request', 'send', document.uri, request.line),
						lens(request.line, 'Copy as cURL', 'copyCurl', document.uri, request.line),
					];
					if (environment) {
						lenses.push(lens(request.line, environment, 'selectEnvironment'));
					}
					return lenses;
				});
			},
		}),
		vscode.languages.registerCodeLensProvider({ language: RESPONSE, scheme: SCHEME }, {
			onDidChangeCodeLenses: lensesChanged.event,
			provideCodeLenses: document => {
				const entry = entryOf(document.uri);
				if (!entry) {
					return [];
				}
				const { exchange } = entry;
				if (exchange.running) {
					return [lens(0, '$(debug-stop) Cancel Request', 'cancel', entry.id)];
				}
				const lenses = [];
				if (history.of(entry.key).some(item => item.id < entry.id)) {
					lenses.push(lens(0, 'Compare With Previous Response', 'compare', entry.id));
				}
				if (exchange.body?.length) {
					lenses.push(lens(0, 'Save Body to File', 'saveBody', entry.id), lens(0, 'Copy Body', 'copyBody', entry.id));
				}
				return lenses;
			},
		}),

		vscode.languages.registerFoldingRangeProvider(selector, {
			provideFoldingRanges: document => language.foldingRanges(parseDocument(document)).map(([start, end]) => new vscode.FoldingRange(start, end)),
		}),
		// The headers are "imports", which the language's default folds on opening.
		vscode.languages.registerFoldingRangeProvider({ language: RESPONSE }, {
			provideFoldingRanges: document => {
				const lines = document.getText().split('\n');
				const header = lines.findIndex(line => /^Headers \(\d+\)$/.test(line));
				if (header < 0) {
					return [];
				}
				let end = header;
				while (lines[end + 1]?.startsWith('    ')) {
					end++;
				}
				const ranges = language.bracketRanges(lines, end + 1, lines.length - 1).map(([from, to]) => new vscode.FoldingRange(from, to));
				if (end > header) {
					ranges.unshift(new vscode.FoldingRange(header, end, vscode.FoldingRangeKind.Imports));
				}
				return ranges;
			},
		}),

		vscode.languages.registerDocumentSymbolProvider(selector, {
			provideDocumentSymbols: document => language.symbols(parseDocument(document)).map(item => new vscode.DocumentSymbol(
				item.name, item.detail, vscode.SymbolKind.Method,
				new vscode.Range(item.start, 0, item.end, document.lineAt(item.end).text.length),
				new vscode.Range(item.line, 0, item.line, document.lineAt(item.line).text.length),
			)),
		}),

		vscode.languages.registerCompletionItemProvider(selector, {
			provideCompletionItems: (document, position) => {
				const model = parseDocument(document);
				const loaded = environments(document);
				const variables = [
					...new Map([
						...[...loaded.values(environmentOf(loaded.names))].map(([name, value]) => [name, value.source]),
						...model.variables.map(item => [item.name, 'this file']),
					]),
				].map(([name, detail]) => ({ name, detail }));
				const found = language.completions(model, position.line, position.character, variables);
				const kinds = { variable: vscode.CompletionItemKind.Variable, method: vscode.CompletionItemKind.Method, header: vscode.CompletionItemKind.Field, value: vscode.CompletionItemKind.Value };
				return found?.items.map(item => Object.assign(new vscode.CompletionItem(item.label, kinds[found.kind]), {
					insertText: item.insert,
					detail: item.detail,
					range: new vscode.Range(position.line, found.replaceFrom, position.line, position.character),
				}));
			},
		}, '{', '$', '.'),

		vscode.languages.registerHoverProvider(selector, {
			provideHover: (document, position) => {
				const text = document.lineAt(position.line).text;
				const item = placeholders(text).find(found => position.character >= found.start && position.character <= found.end);
				if (!item || !vscode.workspace.isTrusted) {
					return;
				}
				const model = parseDocument(document);
				const request = requestAt(model, position.line);
				const resolver = resolverFor(document, model, request?.line ?? position.line);
				const result = resolver.lookup(item.expression);
				const markdown = new vscode.MarkdownString();
				if (result.error) {
					markdown.appendText(result.error);
				} else if (item.expression.startsWith('$') && item.expression.split(' ')[0] !== '$dotenv') {
					markdown.appendText('Generated each time the request is sent.');
				} else {
					const secret = result.secret || isSecretName(item.expression);
					const value = secret ? MASK : mask(result.value, []);
					markdown.appendText(value.length > 500 ? `${value.slice(0, 500)}…` : value || '(empty)');
					markdown.appendMarkdown('\n\n---\n\n');
					markdown.appendText(`${secret ? 'Secret, ' : ''}from ${result.source ?? '.env'}`);
				}
				return new vscode.Hover(markdown, new vscode.Range(position.line, item.start, position.line, item.end));
			},
		}),

		vscode.workspace.onDidOpenTextDocument(checkSoon),
		vscode.workspace.onDidChangeTextDocument(event => checkSoon(event.document)),
		vscode.workspace.onDidSaveTextDocument(document => {
			if (/^(http-client(\.private)?\.env\.json|\.env)$/.test(path.basename(document.uri.fsPath))) {
				refreshAll();
			}
		}),
		vscode.workspace.onDidCloseTextDocument(document => {
			if (isHttp(document)) {
				diagnostics.delete(document.uri);
			}
		}),
		vscode.workspace.onDidGrantWorkspaceTrust(refreshAll),
	);

	const watcher = vscode.workspace.createFileSystemWatcher('**/http-client*.env.json');
	disposables.push(watcher, watcher.onDidCreate(refreshAll), watcher.onDidChange(refreshAll), watcher.onDidDelete(refreshAll));
	vscode.workspace.textDocuments.forEach(checkSoon);
};

exports.deactivate = () => {};
