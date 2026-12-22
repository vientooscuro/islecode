'use strict';
// Archive, Validate, Export, Upload and Show Archives. The arguments are built in lib/archive.js; this file asks the
// user, runs xcodebuild through the shared runner (cancel kills its process tree) and reports. Uploading is the one
// step that cannot be undone, so it always asks in a modal that names what goes where.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const archive = require('./lib/archive');
const ui = require('./ui');
const { ACCOUNTS } = require('./lib/provisioning');

const LAST_KEY = 'rscode.xcode.lastArchive';
const archivesRoot = () => path.join(os.homedir(), 'Library/Developer/Xcode/Archives');
const MAX_LISTED = 50;
const settings = () => vscode.workspace.getConfiguration('rscode.xcode.distribution');

// Whether xcodebuild may create and update profiles, app ids and certificates in the user's Apple account.
const allowsProvisioning = () => vscode.workspace.getConfiguration('sweetpad.build').get('allowProvisioningUpdates') !== false;

function problems(env) {
	env.issues ??= vscode.languages.createDiagnosticCollection('Xcode Distribution');
	return env.issues;
}

// Streams a long xcodebuild run to the output channel and its issues to Problems.
async function stream(env, title, args, extra = {}) {
	const found = new Map();
	const onLine = line => {
		env.output.appendLine(line);
		const issue = archive.parseIssue(line);
		if (issue?.file) {
			const range = new vscode.Range(Math.max(issue.line - 1, 0), Math.max(issue.column - 1, 0), Math.max(issue.line - 1, 0), 1000);
			const diagnostic = new vscode.Diagnostic(range, issue.message, issue.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
			found.set(issue.file, [...(found.get(issue.file) ?? []), diagnostic]);
		}
	};
	problems(env).clear();
	env.output.show(true);
	const result = await ui.withProgress(env, title, signal => ui.runner(env, signal).stream('xcodebuild', args, { cwd: env.root, onStdout: onLine, onStderr: onLine, ...extra }));
	found.forEach((list, file) => problems(env).set(vscode.Uri.file(file), list));
	return result;
}

async function plist(runner, file, extract) {
	const args = extract ? ['-extract', extract, 'json', '-o', '-', file] : ['-convert', 'json', '-o', '-', file];
	const result = await runner.capture('/usr/bin/plutil', args, {});
	return result.code === 0 ? JSON.parse(result.stdout) : {};
}

async function readArchive(env, archivePath) {
	const runner = ui.runner(env);
	const info = await plist(runner, path.join(archivePath, 'Info.plist'), 'ApplicationProperties');
	const raw = async key => (await runner.capture('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', path.join(archivePath, 'Info.plist')], {})).stdout.trim() || undefined;
	const appFolder = info.ApplicationPath ? path.join(archivePath, 'Products', info.ApplicationPath) : undefined;
	const app = appFolder ? await plist(runner, path.join(appFolder, 'Info.plist')) : {};
	return archive.summarize({ path: archivePath, info: { Name: await raw('Name'), SchemeName: await raw('SchemeName'), ApplicationProperties: info }, created: (await raw('CreationDate')) ?? '', app });
}

// Only on an explicit action: the Archives folder is read when the user asks for it.
async function listArchives(env) {
	const root = archivesRoot();
	const days = (await fs.promises.readdir(root).catch(() => [])).sort().reverse();
	const found = [];
	for (const day of days) {
		const names = (await fs.promises.readdir(path.join(root, day)).catch(() => [])).filter(name => name.endsWith('.xcarchive')).sort().reverse();
		found.push(...names.map(name => path.join(root, day, name)));
		if (found.length >= MAX_LISTED) {
			break;
		}
	}
	return Promise.all(found.slice(0, MAX_LISTED).map(item => readArchive(env, item)));
}

async function pickArchive(env, title) {
	const last = env.context.workspaceState.get(LAST_KEY);
	const listed = await listArchives(env);
	const items = listed.map(item => ({ label: item.name, description: `${item.version ? `${item.version} (${item.build})` : ''} ${item.created.slice(0, 10)}`.trim(), detail: item.path, summary: item, picked: item.path === last }));
	items.sort((a, b) => (b.summary.path === last) - (a.summary.path === last));
	const disk = { label: 'Choose Archive from Disk...', alwaysShow: true };
	const picked = await vscode.window.showQuickPick([...items, disk], { title, placeHolder: listed.length === 0 ? 'No archives found in Xcode Archives' : 'Archive' });
	if (picked === disk) {
		const [file] = (await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: true, canSelectMany: false, filters: { Archive: ['xcarchive'] }, title })) ?? [];
		return file ? readArchive(env, file.fsPath) : undefined;
	}
	return picked?.summary;
}

function authOrExplain() {
	const config = settings();
	const auth = archive.authArgs({ ...archive.keySettings(config), provisioning: allowsProvisioning() });
	if (auth.error) {
		vscode.window.showErrorMessage(auth.error);
		return undefined;
	}
	return auth;
}

async function runExport(env, summary, { method, destination, title, keep }) {
	const auth = authOrExplain();
	if (!auth) {
		return undefined;
	}
	const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rscode-xcode-export-'));
	try {
		const optionsPath = path.join(folder, 'ExportOptions.plist');
		await fs.promises.writeFile(optionsPath, archive.exportOptionsPlist({ method, destination, teamId: summary.team || undefined }));
		const exportPath = keep ? path.join(env.context.globalStorageUri.fsPath, 'exports', `${path.basename(summary.path, '.xcarchive')}-${method}`.replace(/[^\w.-]+/g, '_')) : path.join(folder, 'out');
		await fs.promises.mkdir(exportPath, { recursive: true });
		const result = await stream(env, title, archive.exportArgs({ archivePath: summary.path, exportPath, optionsPath, auth: auth.args }));
		return { ...result, exportPath, source: auth.source };
	} finally {
		await fs.promises.rm(folder, { recursive: true, force: true });
	}
}

function finish(result, ok, failure) {
	if (result.aborted) {
		return;
	}
	if (result.code === 0) {
		vscode.window.showInformationMessage(ok);
	} else {
		vscode.window.showErrorMessage(`${failure} (exit ${result.code}). If it asks for an account, add an API key in ${ACCOUNTS}, or sign in under Xcode > Settings > Accounts. See the Xcode output.`);
	}
}

async function archiveCommand(env) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const chosen = await ui.resolveSelection(env, { ask: true });
	if (!chosen || chosen.missing.length > 0) {
		return;
	}
	const archivePath = archive.archivePathFor({ home: os.homedir(), scheme: chosen.scheme, date: new Date() });
	await fs.promises.mkdir(path.dirname(archivePath), { recursive: true });
	const configuration = settings().get('configuration') || undefined;
	const plain = archive.archiveArgs({
		container: env.container,
		scheme: chosen.scheme,
		configuration,
		destination: chosen.destination,
		archivePath,
		derivedDataPath: ui.derivedDataPath(env),
		extra: allowsProvisioning() ? ['-allowProvisioningUpdates'] : [],
	});
	const destination = archive.genericDestination(chosen.destination).replace('generic/platform=', '').replace(',variant=', ' · ');
	const report = { action: 'archive', container: env.container, scheme: chosen.scheme, configuration, destination };
	let args;
	try {
		args = await ui.withProgress(env, `Preparing to archive ${chosen.scheme}`, signal => require('./signing-source').signBuild(env, plain, { signal }));
	} catch (error) {
		if (error.name !== 'AbortError') vscode.window.showErrorMessage(error.message);
		return;
	}
	const result = await stream(env, `Archiving ${chosen.scheme}`, args, { report });
	if (result.aborted) {
		return;
	}
	if (result.code !== 0) {
		vscode.window.showErrorMessage(`Archive failed (exit ${result.code}). See the Xcode output and Problems.`);
		return;
	}
	await env.context.workspaceState.update(LAST_KEY, archivePath);
	const next = await vscode.window.showInformationMessage(`Archived ${chosen.scheme}.`, 'Export...', 'Show in Finder');
	if (next === 'Export...') {
		await exportCommand(env, archivePath);
	} else if (next === 'Show in Finder') {
		await ui.runner(env).capture('open', ['-R', archivePath], {});
	}
}

async function exportCommand(env, known) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const summary = known ? await readArchive(env, known) : await pickArchive(env, 'Export Archive');
	if (!summary) {
		return;
	}
	const method = await vscode.window.showQuickPick(archive.exportMethods(summary.platform).map(item => ({ label: item.label, description: item.method, method: item.method })), { title: `Export ${summary.name}`, placeHolder: 'Method of distribution' });
	if (!method) {
		return;
	}
	const result = await runExport(env, summary, { method: method.method, destination: 'export', title: `Exporting ${summary.name}`, keep: true });
	if (!result) {
		return;
	}
	finish(result, `Exported ${summary.name} to ${result.exportPath}.`, 'Export failed');
	if (result.code === 0) {
		await ui.runner(env).capture('open', ['-R', result.exportPath], {});
	}
}

async function validateCommand(env, known) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const summary = known ? await readArchive(env, known) : await pickArchive(env, 'Validate Archive');
	if (!summary) {
		return;
	}
	const result = await runExport(env, summary, { method: 'validation', destination: 'export', title: `Validating ${summary.name}`, keep: false });
	if (result) {
		finish(result, `${summary.name} passed validation.`, 'Validation failed');
	}
}

async function uploadCommand(env, known) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const auth = authOrExplain();
	if (!auth) {
		return;
	}
	const summary = known ? await readArchive(env, known) : await pickArchive(env, 'Upload to App Store Connect');
	if (!summary) {
		return;
	}
	const upload = 'Upload';
	const answer = await vscode.window.showWarningMessage('Upload to App Store Connect', { modal: true, detail: archive.uploadConfirmation(summary, auth.source) }, upload);
	if (answer !== upload) {
		return;
	}
	const result = await runExport(env, summary, { method: 'app-store-connect', destination: 'upload', title: `Uploading ${summary.name}`, keep: false });
	if (result) {
		finish(result, `Uploaded ${summary.name} ${summary.version} (${summary.build}). It appears in App Store Connect once processing ends.`, 'Upload failed');
	}
}

async function showArchives(env) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const summary = await pickArchive(env, 'Archives');
	if (!summary) {
		return;
	}
	await env.context.workspaceState.update(LAST_KEY, summary.path);
	const actions = { 'Export...': () => exportCommand(env, summary.path), 'Validate...': () => validateCommand(env, summary.path), 'Upload to App Store Connect...': () => uploadCommand(env, summary.path), 'Show in Finder': () => ui.runner(env).capture('open', ['-R', summary.path], {}) };
	const action = await vscode.window.showQuickPick(Object.keys(actions), { title: `${summary.name} ${summary.version}`.trim() });
	await actions[action]?.();
}

function register(env) {
	const bind = (id, fn) => vscode.commands.registerCommand(`rscode.xcode.${id}`, () => fn(env));
	return [bind('archive', archiveCommand), bind('exportArchive', exportCommand), bind('validateArchive', validateCommand), bind('uploadArchive', uploadCommand), bind('showArchives', showArchives)];
}

module.exports = { register, archiveCommand, exportCommand, validateCommand, uploadCommand, showArchives, readArchive };
