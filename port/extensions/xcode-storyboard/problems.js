'use strict';
// Problems and validation: the Problems view shows connections that point nowhere and (on Validate) what ibtool says,
// each on the element it names.
const vscode = require('vscode');

const SEVERITY = { error: 0, warning: 1, notice: 2 };
let collection;

function toDiagnostics(document, problems) {
	return problems.map(problem => {
		const range = new vscode.Range(document.positionAt(problem.start), document.positionAt(problem.end));
		const diagnostic = new vscode.Diagnostic(range, problem.message, SEVERITY[problem.severity] === 0 ? vscode.DiagnosticSeverity.Error : SEVERITY[problem.severity] === 1 ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information);
		diagnostic.source = 'Storyboard';
		return diagnostic;
	});
}

function structural(document) {
	const { openDocument } = require('./lib/model');
	const { structuralProblems } = require('./lib/problems');
	try {
		return structuralProblems(openDocument(document.getText()));
	} catch {
		return [];
	}
}

function register() {
	collection = vscode.languages.createDiagnosticCollection('storyboard');
	const isIb = document => /\.(storyboard|xib)$/.test(document.uri.path);
	const refresh = document => {
		if (isIb(document)) {
			collection.set(document.uri, toDiagnostics(document, structural(document)));
		}
	};
	let timer;
	return vscode.Disposable.from(
		collection,
		vscode.workspace.onDidOpenTextDocument(refresh),
		vscode.workspace.onDidChangeTextDocument(event => {
			clearTimeout(timer);
			timer = setTimeout(() => refresh(event.document), 400);
		}),
		vscode.workspace.onDidCloseTextDocument(document => collection.delete(document.uri)),
	);
}

/** Compiles a copy of the text in scratch with ibtool and returns its issues. Needs a trusted workspace. */
async function compileIssues(context, document, text) {
	if (!vscode.workspace.isTrusted) {
		throw new Error('Validation runs Xcode tools. Trust this workspace to use it.');
	}
	const fs = require('node:fs/promises');
	const path = require('node:path');
	const { compile } = require('./lib/ibtool');
	const dir = await fs.mkdtemp(path.join(await ensure(context.globalStorageUri.fsPath), 'validate-'));
	try {
		const isStoryboard = /\.storyboard$/.test(document.uri.path);
		const source = path.join(dir, `Document.${isStoryboard ? 'storyboard' : 'xib'}`);
		await fs.writeFile(source, text);
		const result = await compile(source, path.join(dir, `Out.${isStoryboard ? 'storyboardc' : 'nib'}`));
		if (result.unparsed) {
			throw new Error(result.unparsed);
		}
		return result.issues;
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

async function ensure(dir) {
	await require('node:fs/promises').mkdir(dir, { recursive: true });
	return dir;
}

/** The Validate command: for the document given or the active custom editor. */
async function validate(context, uri) {
	const target = uri ?? vscode.window.tabGroups.activeTabGroup.activeTab?.input?.uri;
	if (!target || !/\.(storyboard|xib)$/.test(target.path)) {
		void vscode.window.showErrorMessage('Open a storyboard or xib first.');
		return;
	}
	const document = await vscode.workspace.openTextDocument(target);
	const { openDocument } = require('./lib/model');
	const { issuesToProblems, structuralProblems } = require('./lib/problems');
	try {
		const issues = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Validating with ibtool' }, () => compileIssues(context, document, document.getText()));
		const doc = openDocument(document.getText());
		const problems = [...structuralProblems(doc), ...issuesToProblems(doc, issues)];
		collection.set(document.uri, toDiagnostics(document, problems));
		void vscode.window.showInformationMessage(problems.length === 0 ? 'ibtool found no problems.' : `ibtool reported ${problems.length} problem${problems.length === 1 ? '' : 's'}. See the Problems view.`);
	} catch (error) {
		void vscode.window.showErrorMessage(String(error?.message ?? error));
	}
}

module.exports = { register, validate, compileIssues };
