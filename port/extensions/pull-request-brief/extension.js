'use strict';
// Pull Request Brief: an untitled Markdown description of the branch, made only of facts. An agent writes its summary
// when the user asks for it. Nothing is posted.
const { configure } = require('../agent-workspace/lib/git');
const { guarded } = require('../agent-workspace/lib/notify');
const { repository } = require('./lib/git');
const { gather } = require('./lib/facts');
const { templates } = require('./lib/template');
const { compose, SUMMARY } = require('./lib/brief');
const { changes, question, parse, place } = require('./lib/summary');

const CMD = name => `rscode.pullRequestBrief.${name}`;
/** The window asks the user where the text goes, then the agent. Null when the user said no. */
const QUICK = '_isle.agents.quick';
const PURPOSE = 'pullRequest';

exports.activate = (context, vscode = require('vscode')) => {
	const say = guarded(vscode.window);
	/** The drafts by their URI, with the folder each describes. */
	const written = new Map();
	const lenses = new vscode.EventEmitter();
	let running;
	let summarizing;

	const active = () => {
		const document = vscode.window.activeTextEditor?.document;
		return document && written.has(document.uri.toString()) ? document : undefined;
	};
	const track = () => void vscode.commands.executeCommand('setContext', 'rscode.pullRequestBrief.active', Boolean(active()));

	async function folder() {
		const folders = (vscode.workspace.workspaceFolders ?? []).filter(entry => entry.uri.scheme === 'file');
		const editor = vscode.window.activeTextEditor?.document.uri;
		const current = editor && vscode.workspace.getWorkspaceFolder(editor);
		if (current?.uri.scheme === 'file') {
			return current.uri.fsPath;
		}
		if (folders.length < 2) {
			return folders[0]?.uri.fsPath;
		}
		return (await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Folder to describe' }))?.uri.fsPath;
	}

	async function pickTemplate({ root, tracked }) {
		const found = await templates(root, tracked);
		if (found.length < 2) {
			return { text: found[0]?.text };
		}
		const pick = await vscode.window.showQuickPick(found.map(entry => ({ label: entry.name, entry })), { title: 'Pull Request Template' });
		return pick && { text: pick.entry.text };
	}

	async function copy(document = active()) {
		if (!document) {
			void vscode.window.showInformationMessage('Open a pull request brief to copy it.');
			return;
		}
		await vscode.env.clipboard.writeText(document.getText());
		void vscode.window.setStatusBarMessage('Pull request brief copied', 3000);
	}

	const read = (where, signal) => {
		configure(vscode.workspace.getConfiguration('git').inspect?.('path')?.globalValue);
		return repository(where, { baseBranch: vscode.workspace.getConfiguration('rscode.reviewMap').get('baseBranch', ''), signal });
	};
	const failed = error => {
		if (error.name !== 'AbortError') {
			void say.showErrorMessage(`Pull Request Brief: ${String(error.message).trim().split('\n')[0].slice(0, 200)}`);
		}
	};

	async function write(token, progress) {
		const controller = new AbortController();
		token.onCancellationRequested(() => controller.abort());
		const { signal } = controller;
		const where = await folder();
		if (!where) {
			void vscode.window.showInformationMessage('Open a folder with a Git repository to compose a brief.');
			return;
		}
		const repo = await read(where, signal);
		if (!repo.numbers.length && !repo.commits.length) {
			void vscode.window.showInformationMessage('There are no changes to describe.');
			return;
		}
		const template = await pickTemplate(repo);
		if (!template) {
			return;
		}
		const facts = await gather(vscode.extensions, repo, { signal, onStep: name => progress.report({ message: name }) });
		const content = compose(facts, template.text);
		signal.throwIfAborted();
		const document = await vscode.workspace.openTextDocument({ language: 'markdown', content });
		written.set(document.uri.toString(), where);
		const editor = await vscode.window.showTextDocument(document, { preview: false });
		const start = content.indexOf(SUMMARY);
		if (start >= 0) {
			editor.selection = new vscode.Selection(document.positionAt(start), document.positionAt(start + SUMMARY.length));
		}
		track();
		// The editor asked for its lenses before the draft was known.
		lenses.fire();
		return document;
	}

	async function composeBrief() {
		if (running) {
			return running;
		}
		running = (async () => {
			try {
				const document = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Composing pull request brief', cancellable: true }, (progress, token) => write(token, progress));
				if (document) {
					void vscode.window.showInformationMessage('Pull request brief composed from facts. Write the summary, then copy it.', 'Copy').then(choice => choice === 'Copy' && copy(document));
				}
				return document;
			} catch (error) {
				failed(error);
			} finally {
				running = undefined;
			}
		})();
		return running;
	}

	/** Asks an agent and puts its summary in the place of the placeholder, as one edit that Undo takes back. */
	async function summarize(document, token) {
		const controller = new AbortController();
		const { signal } = controller;
		token.onCancellationRequested(() => {
			controller.abort();
			void vscode.commands.executeCommand(QUICK, { purpose: PURPOSE, stop: true });
		});
		const repo = await read(written.get(document.uri.toString()), signal);
		if (!repo.commits.length) {
			void vscode.window.showInformationMessage('Commit your changes first: the summary describes the commits of the branch.');
			return;
		}
		const found = await changes(repo, { signal });
		signal.throwIfAborted();
		const answer = await vscode.commands.executeCommand(QUICK, { purpose: PURPOSE, prompt: question(found, document.getText()) }).then(text => text, error => {
			signal.throwIfAborted();
			throw error;
		});
		signal.throwIfAborted();
		if (answer === null || answer === undefined || document.isClosed) {
			return;
		}
		const result = parse(answer);
		if (!result) {
			throw new Error('The agent gave no summary.');
		}
		const edits = place(document.getText(), SUMMARY, result);
		if (!edits) {
			// The user wrote one meanwhile.
			const choice = await vscode.window.showInformationMessage('The brief has a summary by now, so the one of the agent was not inserted.', 'Copy');
			if (choice === 'Copy') {
				await vscode.env.clipboard.writeText(result.summary);
			}
			return;
		}
		const edit = new vscode.WorkspaceEdit();
		for (const [start, end, text] of edits) {
			edit.replace(document.uri, new vscode.Range(document.positionAt(start), document.positionAt(end)), text);
		}
		await vscode.workspace.applyEdit(edit);
		void say.showInformationMessage(`Check the summary against the change before you post it.${found.left ? ` The agent did not see the whole patch of ${found.left} ${found.left === 1 ? 'file' : 'files'}.` : ''}`);
	}

	async function writeSummary(uri) {
		const document = typeof uri === 'string' ? vscode.workspace.textDocuments.find(entry => entry.uri.toString() === uri) : active();
		if (!document || !written.has(document.uri.toString())) {
			void vscode.window.showInformationMessage('Compose a pull request brief first.');
			return;
		}
		if (summarizing) {
			return summarizing;
		}
		if (!document.getText().includes(SUMMARY)) {
			void vscode.window.showInformationMessage('The brief has a summary already.');
			return;
		}
		summarizing = (async () => {
			try {
				await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Writing the summary', cancellable: true }, (progress, token) => summarize(document, token));
			} catch (error) {
				failed(error);
			} finally {
				summarizing = undefined;
			}
		})();
		return summarizing;
	}

	function codeLenses(document) {
		const at = written.has(document.uri.toString()) ? document.getText().indexOf(SUMMARY) : -1;
		if (at < 0) {
			return [];
		}
		const position = document.positionAt(at);
		return [new vscode.CodeLens(new vscode.Range(position, position), { title: 'Write Summary with Agent', command: CMD('summarize'), arguments: [document.uri.toString()] })];
	}

	context.subscriptions.push(
		vscode.commands.registerCommand(CMD('compose'), composeBrief),
		vscode.commands.registerCommand(CMD('copy'), () => copy()),
		vscode.commands.registerCommand(CMD('summarize'), writeSummary),
		vscode.languages.registerCodeLensProvider({ language: 'markdown', scheme: 'untitled' }, { onDidChangeCodeLenses: lenses.event, provideCodeLenses: codeLenses }),
		lenses,
		vscode.window.onDidChangeActiveTextEditor(track),
		vscode.workspace.onDidCloseTextDocument(document => written.delete(document.uri.toString())),
	);
};
