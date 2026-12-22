'use strict';
// Why This Line: the agent conversation that wrote the line in the editor, found in the local Claude Code and Codex
// session logs, and an optional tint of the lines agents wrote.
const path = require('path');
const { Finder } = require('./lib/find');
const { Cancelled } = require('./lib/scan');
const { EXACT } = require('./lib/match');
const { AGENTS, cardBody, confidenceLabel, resumeCommand } = require('./lib/card');
const { logHomes, rootOf } = require('./lib/sessions');
const { relative } = require('./lib/git');
const { guarded } = require('../agent-workspace/lib/notify');

const CMD = name => `rscode.provenance.${name}`;
const SCHEME = 'rscode-turn';
const MAX_SELECTION = 200;
const MAX_TINTED = 5000;

// The API and the log folders are parameters so that a test brings its own.
exports.activate = (context, vscode = require('vscode'), homes = logHomes()) => {
	const say = guarded(vscode.window);
	const finder = new Finder(homes);
	const controller = vscode.comments.createCommentController('rscode.provenance', 'Why This Line');
	const documents = new Map();
	let opened = 0;
	let thread;
	let card;
	// One search of each kind at a time: a repaint does not stop an answer being looked for.
	const running = new Map();

	const close = () => {
		thread?.dispose();
		thread = card = undefined;
	};

	// Shows progress with a way out only when the answer takes a while.
	const search = async (title, task) => {
		running.get(title)?.cancel();
		const source = new vscode.CancellationTokenSource();
		running.set(title, source);
		let report;
		let timer;
		let finish;
		const work = task(source.token, (done, total) => report?.({ message: `${done} of ${total} sessions` }));
		timer = setTimeout(() => {
			void vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (progress, token) => {
				report = value => progress.report(value);
				token.onCancellationRequested(() => source.cancel());
				return new Promise(resolve => (finish = resolve));
			});
		}, 700);
		try {
			return await work;
		} catch (error) {
			if (error instanceof Cancelled || error?.name === 'Cancelled') {
				return undefined;
			}
			// The message of a parse or file error can quote a log.
			void say.showErrorMessage(`${title} failed: ${error?.code ?? error?.name ?? 'error'}. The file must be in a Git repository.`);
			return undefined;
		} finally {
			clearTimeout(timer);
			finish?.();
		}
	};

	const why = async () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor || editor.document.uri.scheme !== 'file') {
			return;
		}
		const { document, selection } = editor;
		const first = selection.start.line;
		let last = selection.end.line;
		if (last > first && selection.end.character === 0) {
			last--;
		}
		last = Math.min(last, first + MAX_SELECTION - 1);
		const lines = [];
		for (let line = first; line <= last; line++) {
			if (first === last || document.lineAt(line).text.trim()) {
				lines.push(line);
			}
		}
		if (!lines.length) {
			return;
		}
		const found = await search('Why This Line', async (token, onProgress) => {
			const search = await finder.lines({ file: document.uri.fsPath, text: document.getText(), lines, token, onProgress });
			// The turn that wrote most of the selected lines answers for it.
			const groups = new Map();
			for (const [line, result] of search.results) {
				if (result.match) {
					const key = `${result.match.session.file}:${result.match.op.offset}`;
					const group = groups.get(key) ?? { match: result.match, blame: result.blame, line, covered: 0 };
					group.covered++;
					groups.set(key, group);
				}
			}
			const best = [...groups.values()].sort((a, b) => b.covered - a.covered || b.match.confidence - a.match.confidence)[0];
			const turn = best && (await finder.turn(best.match, token));
			return { ...search, best, turn };
		});
		if (found) {
			show(document, new vscode.Range(first, 0, last, 0), found, lines.length);
		}
	};

	const show = (document, range, { repo, results, best, turn }, selected) => {
		close();
		const match = best?.match;
		const blame = best?.blame ?? results.values().next().value.blame;
		const name = file => relative(rootOf(file, repo) ?? match.session.root, file);
		const body = new vscode.MarkdownString(cardBody({ match, turn, blame, relative: name, covered: best?.covered, selected }));
		thread = controller.createCommentThread(document.uri, range, [
			{ author: { name: match ? AGENTS[match.session.provider] : 'Git Blame' }, body, mode: vscode.CommentMode.Preview, label: confidenceLabel(match) },
		]);
		thread.label = 'Why This Line';
		thread.canReply = false;
		thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
		thread.contextValue = match ? 'found' : 'none';
		card = match && { match, turn, name };
	};

	const copyRequest = async () => {
		if (card?.turn.request) {
			await vscode.env.clipboard.writeText(card.turn.request);
			void vscode.window.setStatusBarMessage('Request copied', 3000);
		}
	};

	const copyResume = async () => {
		if (card) {
			const { session } = card.match;
			const command = resumeCommand(session);
			await vscode.env.clipboard.writeText(command);
			void say.showInformationMessage(`Copied "${command}". Run it in ${path.basename(session.cwd)} to open the conversation.`);
		}
	};

	const showChanges = async () => {
		if (!card) {
			return;
		}
		const { match, turn, name } = card;
		const items = turn.files.map(file => ({ label: path.basename(file), description: path.dirname(name(file)).replace(/^\.$/, ''), file }));
		const picked = await vscode.window.showQuickPick(items, { title: 'Changes of This Turn', placeHolder: 'Select a file', matchOnDescription: true });
		if (!picked) {
			return;
		}
		const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${path.basename(picked.file)}.diff`, query: String(++opened) });
		documents.set(uri.toString(), await finder.changes(match.session, turn, picked.file));
		if (documents.size > 20) {
			documents.delete(documents.keys().next().value);
		}
		const document = await vscode.workspace.openTextDocument(uri);
		await vscode.window.showTextDocument(document, { preview: true });
	};

	const tint = agent =>
		vscode.window.createTextEditorDecorationType({
			isWholeLine: true,
			backgroundColor: new vscode.ThemeColor(`rscode.provenance.${agent}Background`),
			overviewRulerColor: new vscode.ThemeColor(`rscode.provenance.${agent}Ruler`),
			overviewRulerLane: vscode.OverviewRulerLane.Left,
		});
	let tints;
	let timer;

	const paint = async () => {
		const editor = vscode.window.activeTextEditor;
		if (!tints || !editor || editor.document.uri.scheme !== 'file') {
			return;
		}
		const { document } = editor;
		const version = document.version;
		const lines = [];
		for (let line = 0; line < Math.min(document.lineCount, MAX_TINTED); line++) {
			lines.push(line);
		}
		const found = await search('Show Agent Lines', (token, onProgress) =>
			finder.lines({ file: document.uri.fsPath, text: document.getText(), lines, token, onProgress }),
		);
		if (!found || !tints || document.version !== version) {
			return;
		}
		const ranges = { claude: [], codex: [] };
		for (const [line, { match }] of found.results) {
			if (match) {
				const hover = `${AGENTS[match.session.provider]}, ${match.confidence === EXACT ? 'exact match' : 'likely'}`;
				ranges[match.session.provider].push({ range: new vscode.Range(line, 0, line, 0), hoverMessage: hover });
			}
		}
		editor.setDecorations(tints.claude, ranges.claude);
		editor.setDecorations(tints.codex, ranges.codex);
		if (!ranges.claude.length && !ranges.codex.length) {
			void vscode.window.setStatusBarMessage('No agent lines found in this file', 4000);
		}
	};

	const later = () => {
		clearTimeout(timer);
		if (tints) {
			timer = setTimeout(() => void paint(), 500);
		}
	};

	const toggle = async on => {
		await vscode.commands.executeCommand('setContext', 'rscode.provenance.agentLines', on);
		tints?.claude.dispose();
		tints?.codex.dispose();
		tints = on ? { claude: tint('claude'), codex: tint('codex') } : undefined;
		if (on) {
			await paint();
		} else {
			clearTimeout(timer);
			running.get('Show Agent Lines')?.cancel();
		}
	};

	context.subscriptions.push(
		controller,
		vscode.workspace.registerTextDocumentContentProvider(SCHEME, { provideTextDocumentContent: uri => documents.get(uri.toString()) ?? '' }),
		vscode.commands.registerCommand(CMD('why'), why),
		vscode.commands.registerCommand(CMD('close'), close),
		vscode.commands.registerCommand(CMD('copyRequest'), copyRequest),
		vscode.commands.registerCommand(CMD('copyResume'), copyResume),
		vscode.commands.registerCommand(CMD('showChanges'), showChanges),
		vscode.commands.registerCommand(CMD('showAgentLines'), () => toggle(true)),
		vscode.commands.registerCommand(CMD('hideAgentLines'), () => toggle(false)),
		vscode.window.onDidChangeActiveTextEditor(later),
		vscode.workspace.onDidSaveTextDocument(later),
		{ dispose: () => (clearTimeout(timer), running.forEach(source => source.cancel()), close(), tints?.claude.dispose(), tints?.codex.dispose()) },
	);
};
