'use strict';
// Readable Logs: structured and plain log files as one short line per event, with a filter, grouping, follow and a
// trimmed copy for an agent. The files are read by lib/, the editor shows read-only documents.
const fs = require('fs/promises');
const path = require('path');
const { LogView, count } = require('./lib/view');
const { READ } = require('./lib/reader');
const { eventJson, localTime } = require('./lib/render');
const { parseLine, TRACE_KEYS, REQUEST_KEYS, LEVELS } = require('./lib/parse');
const { term } = require('./lib/filter');
const { patternOf } = require('./lib/pattern');
const { suggestions } = require('./lib/suggest');
const { forAgent } = require('./lib/agent');
const { findPaths, resolvePath, fileInside, looksStructured } = require('./lib/links');
const { clean, clip } = require('./lib/clean');
const { guarded, plain } = require('../agent-workspace/lib/notify');

const SCHEME = 'rscode-log';
const EVENT_SCHEME = 'rscode-log-event';
const LANGUAGE = 'rscode-readable-log';
const CMD = name => `rscode.logReader.${name}`;
const LOG_FILE = /\.(log|jsonl|ndjson|out|txt)(\.\d+)?$/i;
const SIZES = [2000, 8000, 20000];
const MAX_LINKS = 2000;
const MAX_LOOKUPS = 300;
const FOLLOW_MS = 1000;
const MAX_REMEMBERED = 30;
const ENDED = 'The log session ended. Open the Log Again';
const AGAIN = 'Open the Log Again';
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

exports.activate = (context, vscode = require('vscode')) => {
	const say = guarded(vscode.window);
	const views = new Map();
	// Unique across restarts: a restored tab must not read another session's log.
	const run = Date.now().toString(36);
	let nextId = 1;
	const changed = new vscode.EventEmitter();
	const status = vscode.window.createStatusBarItem('rscode.logReader', vscode.StatusBarAlignment.Right, 100);
	status.name = 'Readable Log';
	context.subscriptions.push(changed, status);

	const roots = () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
	const setContext = (key, value) => void vscode.commands.executeCommand('setContext', `rscode.logReader.${key}`, value);
	const idOf = uri => new URLSearchParams(uri.query).get('s');
	const viewOf = uri => (uri?.scheme === SCHEME ? views.get(idOf(uri)) : undefined);
	const uriOf = view => vscode.Uri.from({ scheme: SCHEME, path: `/${view.title()}`, query: `s=${view.id}` });
	const editorsOf = view => vscode.window.visibleTextEditors.filter(editor => editor.document.uri.scheme === SCHEME && idOf(editor.document.uri) === view.id);
	const register = view => {
		view.id = `${run}-${nextId++}`;
		views.set(view.id, view);
		// What a restored tab needs to open the same files again; pasted text is not kept.
		const sessions = (context.workspaceState.get('sessions') ?? []).slice(1 - MAX_REMEMBERED);
		sessions.push({ id: view.id, paths: view.specs.flatMap(spec => (spec.path ? [spec.path] : [])), filter: view.filter });
		void context.workspaceState.update('sessions', sessions);
		return view;
	};

	/** The active readable log and the line of the cursor. */
	const active = () => {
		const editor = vscode.window.activeTextEditor;
		const view = viewOf(editor?.document.uri);
		return view?.window ? { editor, view, line: editor.selection.active.line } : undefined;
	};

	const selected = () => {
		const current = active();
		const event = current?.view.eventAt(current.line);
		if (!event) {
			void vscode.window.showInformationMessage('Put the cursor on an event of a readable log.');
		}
		return event && { ...current, event };
	};

	const withProgress = (title, work) =>
		vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: plain(title), cancellable: true }, (progress, token) => work({ cancelled: () => token.isCancellationRequested }));

	async function load(view) {
		// A notification only for a read that takes long.
		let done = false;
		let stop = false;
		const loading = view.load({ cancelled: () => stop }).finally(() => (done = true));
		const slow = setTimeout(() => {
			if (!done) {
				void withProgress(`Reading ${view.name}`, async ({ cancelled }) => {
					while (!done) {
						stop ||= cancelled();
						await new Promise(resolve => setTimeout(resolve, 100));
					}
				});
			}
		}, 700);
		try {
			await loading;
		} finally {
			clearTimeout(slow);
		}
	}

	async function show(view, { replace, column } = {}) {
		try {
			await load(view);
		} catch (error) {
			views.delete(view.id);
			await say.showErrorMessage(`Cannot read the log: ${error.message}`);
			return;
		}
		const document = await vscode.workspace.openTextDocument(uriOf(view));
		if (document.languageId !== LANGUAGE) {
			await vscode.languages.setTextDocumentLanguage(document, LANGUAGE);
		}
		const editor = await vscode.window.showTextDocument(document, { preview: false, viewColumn: column });
		if (view.window.truncated || view.follow) {
			reveal(editor);
		}
		if (replace && replace !== view) {
			await close(replace);
		}
		contextOf(editor);
	}

	/** The last page of the document: placed by its first line, which every view height agrees on. */
	const reveal = editor => {
		const ranges = editor.visibleRanges ?? [];
		const end = editor.document.lineCount - 1;
		const bottom = ranges.length ? ranges[ranges.length - 1].end.line : 0;
		if (bottom >= end - 1) {
			return;
		}
		const page = ranges.length ? bottom - ranges[0].start.line : 0;
		const top = new vscode.Position(Math.max(0, end - Math.max(page - 1, 20)), 0);
		editor.revealRange(new vscode.Range(top, top), vscode.TextEditorRevealType.AtTop);
	};

	async function close(view) {
		const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => tab.input?.uri?.scheme === SCHEME && idOf(tab.input.uri) === view.id);
		if (tabs.length) {
			await vscode.window.tabGroups.close(tabs);
		}
	}

	async function specsOf(uris) {
		const specs = [];
		for (const uri of uris) {
			if (uri.scheme === 'file' && (await fs.stat(uri.fsPath).then(stat => stat.isFile(), () => false))) {
				specs.push({ name: path.basename(uri.fsPath), path: uri.fsPath });
			}
		}
		return specs;
	}

	async function open(uri, uris) {
		let chosen = uris?.length ? uris : uri?.scheme ? [uri] : undefined;
		chosen ??= [vscode.window.activeTextEditor?.document.uri ?? vscode.window.tabGroups.activeTabGroup.activeTab?.input?.uri].filter(item => item?.scheme === 'file' && LOG_FILE.test(item.fsPath));
		if (!chosen.length) {
			chosen = (await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: 'Open as Readable Log' })) ?? [];
		}
		if (!chosen.length) {
			return;
		}
		const specs = await specsOf(chosen);
		if (!specs.length) {
			await vscode.window.showInformationMessage('Select one or more log files.');
			return;
		}
		const name = specs.length === 1 ? specs[0].name : `${specs.length} Logs`;
		await show(register(new LogView({ specs, name, roots: roots() })));
	}

	async function openText(name, text) {
		if (!text?.trim()) {
			await say.showInformationMessage(`${name} has no text.`);
			return;
		}
		await show(register(new LogView({ specs: [{ name, text }], name, roots: roots() })));
	}

	async function openTerminalSelection() {
		// Read from the terminal itself: a copy through the clipboard would destroy what it holds besides text.
		const text = vscode.window.activeTerminal?.selection;
		if (text) {
			await openText('Terminal', text);
			return;
		}
		const paste = 'Open Clipboard as Readable Log';
		if ((await vscode.window.showInformationMessage('Copy the terminal selection, then open the clipboard as a log.', paste)) === paste) {
			await vscode.commands.executeCommand(CMD('openClipboard'));
		}
	}

	/** The files and filter of a session that ended with the window. */
	async function reopen(id) {
		const session = (context.workspaceState.get('sessions') ?? []).find(item => item.id === id);
		const specs = session ? await specsOf(session.paths.map(file => vscode.Uri.file(file))) : [];
		if (!specs.length) {
			await open();
			return;
		}
		const name = specs.length === 1 ? specs[0].name : `${specs.length} Logs`;
		await show(register(new LogView({ specs, name, filter: session.filter, roots: roots() })));
	}

	const apply = async (view, filter) => {
		if (filter.trim() !== view.filter) {
			await show(register(view.with(filter.trim())), { replace: view });
		}
	};

	function askFilter() {
		const current = active();
		if (!current) {
			return;
		}
		const { view } = current;
		const picker = vscode.window.createQuickPick();
		picker.title = 'Filter Log';
		picker.placeholder = 'level>=warn service:api "timeout" -path:/health traceId:abc';
		picker.value = view.filter ? `${view.filter} ` : '';
		picker.ignoreFocusOut = true;
		// The query is the value: the items must keep their order, not be ranked against it.
		picker.sortByLabel = false;
		const update = () => {
			const query = picker.value.trim();
			const apply = { label: query ? `Filter: ${query}` : 'Show All Events', query: picker.value, apply: true, alwaysShow: true };
			const items = suggestions(picker.value, view.window.events).map(item => ({ label: item.query.trim(), description: item.detail, query: item.query, alwaysShow: true }));
			picker.items = [apply, ...items];
			picker.activeItems = [apply];
		};
		picker.onDidChangeValue(update);
		picker.onDidAccept(() => {
			const item = picker.selectedItems[0] ?? picker.activeItems[0];
			if (item && !item.apply) {
				picker.value = item.query;
				update();
				return;
			}
			const query = picker.value;
			picker.hide();
			void apply(view, query);
		});
		picker.onDidHide(() => picker.dispose());
		update();
		picker.show();
	}

	async function showTrace() {
		const found = selected();
		if (!found) {
			return;
		}
		for (const [field, keys] of [['traceId', TRACE_KEYS], ['requestId', REQUEST_KEYS]]) {
			const value = keys.map(key => found.event.fields.get(key)).find(Boolean);
			if (value) {
				await apply(found.view, term(field, value, '='));
				return;
			}
		}
		await vscode.window.showInformationMessage('This event has no trace, request or correlation id.');
	}

	async function hideSimilar() {
		const found = selected();
		if (found) {
			await apply(found.view, `${found.view.filter} -${term('pattern', patternOf(found.event))}`);
		}
	}

	async function showEvent() {
		const found = selected();
		if (!found) {
			return;
		}
		const uri = vscode.Uri.from({ scheme: EVENT_SCHEME, path: '/Event.json', query: `s=${found.view.id}&o=${found.event.offset}&f=${found.event.file}&r=${found.event.record ?? 0}` });
		const document = await vscode.workspace.openTextDocument(uri);
		changed.fire(uri);
		// The json language is a built-in that may be disabled.
		await vscode.languages.setTextDocumentLanguage(document, 'json').then(undefined, () => {});
		await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true, preview: true });
	}

	async function goToLine() {
		const found = selected();
		if (!found) {
			return;
		}
		const origin = await found.view.originOf(found.event);
		if (!origin) {
			await vscode.window.showInformationMessage('This text was pasted: it has no original file.');
			return;
		}
		const position = new vscode.Position(origin.line - 1, 0);
		await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(origin.path), { selection: new vscode.Range(position, position), preview: true });
	}

	async function groupSimilar() {
		const current = active();
		if (!current) {
			return;
		}
		const { view } = current;
		const { groups, total, other } = await withProgress(`Grouping ${view.name}`, options => view.group(options));
		const when = time => (time === null ? '' : localTime(time, true));
		const items = groups.slice(0, 500).map(group => ({
			label: `${count(group.count)} ×  ${clip(clean(group.pattern), 120)}`,
			description: group.level === null ? '' : LEVELS[group.level],
			detail: [group.logger === null ? '' : clip(clean(group.logger), 40), group.first === null ? '' : `${when(group.first)} to ${when(group.last)}`].filter(Boolean).join('  ·  '),
			group,
		}));
		const picked = await vscode.window.showQuickPick(items, {
			title: `${count(total)} events, ${count(groups.length)} patterns${other ? `, ${count(other)} events of further patterns not counted` : ''}`,
			placeHolder: 'Show the events of a pattern',
			matchOnDescription: true,
		});
		if (picked) {
			const level = picked.group.level === null ? '' : ` level:${LEVELS[picked.group.level].toLowerCase()}`;
			await apply(view, `${view.filter}${level} ${term('pattern', picked.group.pattern)}`);
		}
	}

	function excerpt(view, tokens) {
		const header = [`Source: ${view.specs.map(spec => spec.name).join(', ')}.`];
		if (view.filter) {
			header.push(`Filter: ${view.filter}`);
		}
		if (view.window.truncated) {
			header.push(`Only the newest ${count(view.window.events.length)} matching events were read.`);
		}
		return forAgent(view.window.events, { tokens, header });
	}

	async function sendToAgent() {
		const current = active();
		if (!current) {
			return;
		}
		const { view } = current;
		// A chat takes 48 KiB and cuts more at the top, where the notes are. Not every letter is one byte.
		let tokens = 8000;
		let { text } = excerpt(view, tokens);
		while (Buffer.byteLength(text) > 44 * 1024) {
			tokens /= 2;
			({ text } = excerpt(view, tokens));
		}
		const names = view.specs.map(spec => spec.name).join(', ');
		await vscode.commands.executeCommand('_isle.agents.attach', { label: `Log: ${clip(clean(names), 100)}`, text, draft: 'What went wrong in this log? Name the likely cause first.' });
	}

	async function copyForAgent() {
		const current = active();
		if (!current) {
			return;
		}
		const { view } = current;
		const items = [...SIZES.map(tokens => ({ label: `About ${count(tokens)} Tokens`, tokens })), { label: 'Other Size...', tokens: 0 }];
		const picked = await vscode.window.showQuickPick(items, { placeHolder: 'How much of the log the agent should read' });
		let tokens = picked?.tokens;
		if (picked && !tokens) {
			const value = await vscode.window.showInputBox({ prompt: 'Size in tokens', value: '4000', validateInput: text => (/^\d{3,6}$/.test(text) ? undefined : 'A number from 100 to 999999.') });
			tokens = value && Number(value);
		}
		if (!tokens) {
			return;
		}
		const result = excerpt(view, tokens);
		await vscode.env.clipboard.writeText(result.text);
		vscode.window.setStatusBarMessage(`Copied ${count(result.shown)} events, about ${count(Math.ceil(result.text.length / 4))} tokens${result.omitted ? `, ${count(result.omitted)} left out` : ''}.`, 6000);
	}

	async function redraw(view) {
		view.draw();
		changed.fire(uriOf(view));
	}

	async function setRelative(relative) {
		const current = active();
		if (current) {
			current.view.relative = relative;
			await redraw(current.view);
			contextOf(current.editor);
		}
	}

	// Follow: a stat every second while a followed log is on screen and nowhere else.
	let timer;
	function schedule() {
		const wanted = [...views.values()].some(view => view.follow && editorsOf(view).length);
		if (wanted && !timer) {
			timer = setInterval(() => void tick(), FOLLOW_MS);
		} else if (!wanted && timer) {
			clearInterval(timer);
			timer = undefined;
		}
	}
	context.subscriptions.push({ dispose: () => clearInterval(timer) });

	async function tick() {
		for (const view of views.values()) {
			if (!view.follow || view.paused || view.ticking || !view.window || !editorsOf(view).length) {
				continue;
			}
			view.ticking = true;
			try {
				if (await view.extend()) {
					changed.fire(uriOf(view));
				}
			} catch (error) {
				// The file may be gone between a rotation and its successor.
				view.note = `Following: ${error.message}`;
			} finally {
				view.ticking = false;
			}
		}
	}

	async function setFollow(follow) {
		const current = active();
		if (!current) {
			return;
		}
		const { view, editor } = current;
		if (follow && view.specs.some(spec => spec.path === undefined)) {
			await vscode.window.showInformationMessage('Only files can be followed.');
			return;
		}
		view.follow = follow;
		view.paused = false;
		await load(view);
		changed.fire(uriOf(view));
		if (follow) {
			reveal(editor);
		}
		contextOf(editor);
		schedule();
	}

	function contextOf(editor) {
		const view = viewOf(editor?.document.uri);
		// A closed tab frees its events; a reopened one reads them again.
		if (view && !view.window) {
			void load(view).then(() => changed.fire(uriOf(view)), () => {});
		}
		setContext('following', Boolean(view?.follow));
		setContext('relative', Boolean(view?.relative));
		setContext('filtered', Boolean(view?.filter));
		if (view?.follow) {
			status.text = view.paused ? '$(debug-pause) Log follow paused' : '$(sync) Following log';
			status.tooltip = view.paused ? 'Scroll to the end to follow again.' : 'New events are added as the file grows. Scroll up to pause.';
			status.show();
		} else {
			status.hide();
		}
	}

	// The editor title button on a file that reads as a structured log.
	const structured = new Set();
	async function sniff() {
		const uri = vscode.window.tabGroups.activeTabGroup.activeTab?.input?.uri;
		if (uri?.scheme !== 'file' || !LOG_FILE.test(uri.fsPath) || structured.has(uri.fsPath)) {
			return;
		}
		// A workspace file that links out of the workspace is not read.
		if (roots().some(root => uri.fsPath.startsWith(root + path.sep)) && !(await fileInside(uri.fsPath, roots()))) {
			return;
		}
		const handle = await fs.open(uri.fsPath, READ).catch(() => undefined);
		if (!handle) {
			return;
		}
		try {
			if ((await handle.stat()).isFile()) {
				const buffer = Buffer.alloc(16 * 1024);
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
				if (looksStructured(buffer.toString('utf8', 0, bytesRead), parseLine)) {
					structured.add(uri.fsPath);
					setContext('structured', [...structured]);
				}
			}
		} finally {
			await handle.close();
		}
	}

	async function links(document) {
		const view = viewOf(document.uri);
		if (!view) {
			const at = document.lineAt(0).text.indexOf(AGAIN);
			if (at < 0) {
				return [];
			}
			const target = vscode.Uri.parse(`command:${CMD('reopen')}?${encodeURIComponent(JSON.stringify([idOf(document.uri)]))}`);
			return [new vscode.DocumentLink(new vscode.Range(0, at, 0, at + AGAIN.length), target)];
		}
		if (!view.window) {
			return [];
		}
		const folders = roots();
		const lookups = new Map();
		const search = async name => (await vscode.workspace.findFiles(`**/${name}`, '**/node_modules/**', 1))[0]?.fsPath;
		const found = [];
		for (let line = 0; line < document.lineCount && found.length < MAX_LINKS; line++) {
			const text = document.lineAt(line).text;
			if (!text.includes('.')) {
				continue;
			}
			for (const reference of findPaths(text)) {
				let lookup = lookups.get(reference.file);
				if (lookup === undefined) {
					if (lookups.size >= MAX_LOOKUPS) {
						continue;
					}
					// Beside the log as well as in the workspace.
					const beside = view.specs.flatMap(spec => (spec.path ? [path.dirname(spec.path)] : [])).filter(dir => folders.some(root => dir.startsWith(root)));
					lookup = await resolvePath(reference.file, [...beside, ...folders], search);
					lookups.set(reference.file, lookup ?? null);
				}
				if (lookup) {
					const target = vscode.Uri.file(lookup).with({ fragment: `L${reference.line},${reference.column}` });
					found.push(new vscode.DocumentLink(new vscode.Range(line, reference.start, line, reference.end), target));
				}
			}
		}
		return found;
	}

	context.subscriptions.push(
		vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
			onDidChange: changed.event,
			provideTextDocumentContent: async uri => {
				const view = views.get(idOf(uri));
				if (!view) {
					return `${ENDED}\n`;
				}
				if (!view.window) {
					await load(view);
				}
				return view.text;
			},
		}),
		vscode.workspace.registerTextDocumentContentProvider(EVENT_SCHEME, {
			onDidChange: changed.event,
			provideTextDocumentContent: uri => {
				const query = new URLSearchParams(uri.query);
				const event = views.get(query.get('s'))?.window?.events.find(item => String(item.offset) === query.get('o') && String(item.file) === query.get('f') && String(item.record ?? 0) === query.get('r'));
				return event ? eventJson(event).replace(INVISIBLE, '') : '// This event is no longer in the view.\n';
			},
		}),
		vscode.languages.registerHoverProvider({ scheme: SCHEME }, {
			provideHover(document, position) {
				const event = viewOf(document.uri)?.eventAt(position.line);
				if (!event) {
					return undefined;
				}
				const markdown = new vscode.MarkdownString();
				markdown.appendCodeblock(clip(eventJson(event).replace(INVISIBLE, ''), 3000), 'json');
				return new vscode.Hover(markdown);
			},
		}),
		vscode.languages.registerDocumentLinkProvider({ scheme: SCHEME }, { provideDocumentLinks: links }),
		vscode.window.onDidChangeActiveTextEditor(editor => {
			contextOf(editor);
			schedule();
		}),
		vscode.window.onDidChangeVisibleTextEditors(schedule),
		vscode.window.onDidChangeTextEditorVisibleRanges(({ textEditor, visibleRanges }) => {
			const view = viewOf(textEditor.document.uri);
			if (!view?.follow || !visibleRanges.length) {
				return;
			}
			const top = visibleRanges[0].start.line;
			const bottom = visibleRanges[visibleRanges.length - 1].end.line;
			const atEnd = bottom >= textEditor.document.lineCount - 3;
			// Only a move upwards pauses: an update grows the document before the view catches up.
			const paused = atEnd ? false : view.paused || top < (view.top ?? 0);
			view.top = top;
			if (paused !== view.paused) {
				view.paused = paused;
				contextOf(textEditor);
			}
		}),
		vscode.workspace.onDidChangeTextDocument(({ document }) => {
			const view = viewOf(document.uri);
			if (view?.follow && !view.paused) {
				editorsOf(view).forEach(reveal);
			}
		}),
		vscode.window.tabGroups.onDidChangeTabs(event => {
			for (const tab of event.closed) {
				const view = viewOf(tab.input?.uri);
				if (view) {
					view.follow = false;
					view.release();
				}
			}
			schedule();
			void sniff();
		}),
		vscode.commands.registerCommand(CMD('open'), open),
		vscode.commands.registerCommand(CMD('openClipboard'), async () => openText('Clipboard', await vscode.env.clipboard.readText())),
		vscode.commands.registerCommand(CMD('openTerminalSelection'), openTerminalSelection),
		vscode.commands.registerCommand(CMD('reopen'), reopen),
		vscode.commands.registerCommand(CMD('filter'), askFilter),
		vscode.commands.registerCommand(CMD('clearFilter'), async () => {
			const current = active();
			if (current) {
				await apply(current.view, '');
			}
		}),
		vscode.commands.registerCommand(CMD('showTrace'), showTrace),
		vscode.commands.registerCommand(CMD('hideSimilar'), hideSimilar),
		vscode.commands.registerCommand(CMD('showEvent'), showEvent),
		vscode.commands.registerCommand(CMD('goToLine'), goToLine),
		vscode.commands.registerCommand(CMD('groupSimilar'), groupSimilar),
		vscode.commands.registerCommand(CMD('copyForAgent'), copyForAgent),
		vscode.commands.registerCommand(CMD('sendToAgent'), sendToAgent),
		vscode.commands.registerCommand(CMD('follow'), () => setFollow(true)),
		vscode.commands.registerCommand(CMD('stopFollow'), () => setFollow(false)),
		vscode.commands.registerCommand(CMD('relativeTime'), () => setRelative(true)),
		vscode.commands.registerCommand(CMD('localTime'), () => setRelative(false)),
	);
	context.subscriptions.push({ dispose: () => views.clear() });
	void sniff();
};

exports.deactivate = () => {};
