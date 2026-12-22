'use strict';
// Pull Request Brief: an untitled Markdown description of the branch, made only of facts. Nothing is posted.
const { configure } = require('../agent-workspace/lib/git');
const { guarded } = require('../agent-workspace/lib/notify');
const { repository } = require('./lib/git');
const { gather } = require('./lib/facts');
const { templates } = require('./lib/template');
const { compose, SUMMARY } = require('./lib/brief');

const CMD = name => `rscode.pullRequestBrief.${name}`;

exports.activate = (context, vscode = require('vscode')) => {
	const say = guarded(vscode.window);
	const written = new Set();
	let running;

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

	async function write(token, progress) {
		const controller = new AbortController();
		token.onCancellationRequested(() => controller.abort());
		const { signal } = controller;
		const where = await folder();
		if (!where) {
			void vscode.window.showInformationMessage('Open a folder with a Git repository to compose a brief.');
			return;
		}
		configure(vscode.workspace.getConfiguration('git').inspect?.('path')?.globalValue);
		const repo = await repository(where, {
			baseBranch: vscode.workspace.getConfiguration('rscode.reviewMap').get('baseBranch', ''),
			signal,
		});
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
		written.add(document.uri.toString());
		const editor = await vscode.window.showTextDocument(document, { preview: false });
		const start = content.indexOf(SUMMARY);
		if (start >= 0) {
			editor.selection = new vscode.Selection(document.positionAt(start), document.positionAt(start + SUMMARY.length));
		}
		track();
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
				if (error.name !== 'AbortError') {
					void say.showErrorMessage(`Pull Request Brief: ${String(error.message).trim().split('\n')[0].slice(0, 200)}`);
				}
			} finally {
				running = undefined;
			}
		})();
		return running;
	}

	context.subscriptions.push(
		vscode.commands.registerCommand(CMD('compose'), composeBrief),
		vscode.commands.registerCommand(CMD('copy'), () => copy()),
		vscode.window.onDidChangeActiveTextEditor(track),
		vscode.workspace.onDidCloseTextDocument(document => written.delete(document.uri.toString())),
	);
};
