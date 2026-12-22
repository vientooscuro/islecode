'use strict';
const vscode = require('vscode');
const os = require('node:os');
const path = require('node:path');
const ui = require('./ui');
const derivedData = require('./lib/derived-data');
const diagnostics = require('./lib/diagnostics');
const { absolutePath, containsPath, insideWorkspace } = require('./lib/safe');
const { selectionArgs, report, destinationLabel, destinationSDK } = require('./lib/xcodebuild');
const { isMac } = require('./lib/selection');

/** The user's extra arguments without the ones the picker owns, and the derived data folder they or the setting name. */
function configuredArguments(env, settings) {
	const args = ui.extraBuildArgs(settings);
	const extra = [];
	let derivedDataPath = ui.derivedDataPath(env);
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === '-derivedDataPath') {
			if (args[index + 1]) derivedDataPath = path.resolve(env.root, args[++index]);
		} else if (['-project', '-workspace', '-scheme', '-configuration', '-destination'].includes(arg)) {
			// The picker and the journal describe this exact invocation.
			index++;
		} else if (arg !== 'build' && arg !== 'clean') {
			extra.push(arg);
		}
	}
	return { extra, derivedDataPath };
}

function configuredOptions(env, selection) {
	const settings = vscode.workspace.getConfiguration('sweetpad.build');
	const arch = settings.get('arch');
	const environment = settings.get('env');
	const { extra, derivedDataPath } = configuredArguments(env, settings);
	if (derivedDataPath) extra.push('-derivedDataPath', derivedDataPath);
	if (!isMac(selection.destination) && settings.get('allowProvisioningUpdates') !== false && !extra.includes('-allowProvisioningUpdates')) {
		extra.push('-allowProvisioningUpdates');
	}
	if (typeof arch === 'string' && arch) {
		for (const value of [`ARCHS=${arch}`, `VALID_ARCHS=${arch}`, 'ONLY_ACTIVE_ARCH=NO']) {
			if (!extra.some(arg => arg.startsWith(value.split('=')[0] + '='))) extra.push(value);
		}
	}
	return {
		extra, derivedDataPath,
		env: environment && typeof environment === 'object' && !Array.isArray(environment)
			? { ...process.env, ...Object.fromEntries(Object.entries(environment).map(([key, value]) => [key, ui.expandBuildSetting(value)])) }
			: undefined,
	};
}

/** The device a profile has to hold; a generic destination takes any. */
function deviceOf(destination) {
	return /^(?:iOS|watchOS|tvOS|visionOS)Device$/.test(destination?.type) ? { name: destination.name, udid: destination.id.replace(/^[a-z]+device-/i, '') } : undefined;
}

/**
 * Builds or cleans the chosen scheme. `configure` may choose another configuration for this build, or none to give up;
 * `flags` are build settings of this build alone; `done` runs after a successful one with what it was built with.
 */
async function perform(env, action, { title: heading, configure, flags: own = [], done, signal: external } = {}) {
	if (!(await ui.requireTrust())) return;
	const { root, container } = env;
	if (!container && vscode.workspace.getConfiguration('sweetpad.build').get('xcodeWorkspacePath')) {
		throw new Error('The configured Xcode workspace is unavailable. Check sweetpad.build.xcodeWorkspacePath.');
	}
	if (vscode.env?.remoteName || !root || !container) throw new Error('Choose a local Xcode workspace or project.');
	const current = () => vscode.workspace.isTrusted && env.root === root && env.container?.path === container.path;
	const title = heading ?? (action === 'clean' ? 'Clean' : 'Build');
	await ui.withProgress(env, 'Xcode: ' + title, async progress => {
		const signal = external ? ui.buildSignal(env, progress, external) : progress;
		const selection = await ui.resolveSelection(env, { ask: true, signal, allowGeneric: true });
		if (!selection || selection.missing.length || signal.aborted || !current()) return;
		if (configure) selection.configuration = await configure(selection);
		if (!selection.configuration || signal.aborted || !current()) return;
		const { scheme, configuration, destination } = selection;
		const sdk = destinationSDK(destination);
		if (!sdk) throw new Error('Choose an Xcode destination for this scheme.');
		const { extra, env: environment, derivedDataPath } = configuredOptions(env, selection);
		const flags = action === 'build' ? [...diagnostics.buildFlags(await require('./mac').options(env, selection)), ...own] : [];
		if (signal.aborted || !current()) return;
		const target = { ...selection, container };
		if (action === 'build' && !extra.includes('-showBuildTimingSummary')) extra.push('-showBuildTimingSummary');
		const log = line => env.output.appendLine(line);
		log(`${title} ${scheme} (${configuration}) · ${destinationLabel(destination)}`);
		const signed = await require('./signing-source').signBuild(env, [...selectionArgs(target, extra), ...extra, ...flags, action], { destination, device: deviceOf(destination), signal, environment });
		if (signal.aborted || !current()) return;
		const result = await ui.waitForBuilds(env, options => ui.runBuild(env, signed.args, options, current), {
			cwd: root, signal, env: Object.keys(signed.env).length > 0 ? { ...(environment ?? process.env), ...signed.env } : environment, onStdout: log, onStderr: log, report: report(action, target),
		});
		if (result.aborted || signal.aborted || !current()) return;
		if (result.code !== 0) throw new Error(`${title} failed. See Build Reports or the Xcode output.`);
		await refreshIndex(env, target, { root, sdk, derivedDataPath, shouldClean: action === 'clean' });
		if (signal.aborted || !current()) return;
		await done?.({
			scheme, configuration, destination, signal, environment,
			args: [...selectionArgs(target, extra), ...extra.filter(arg => !['-showBuildTimingSummary', '-allowProvisioningUpdates'].includes(arg)), ...flags],
		});
	});
}

// The index bridge is optional. A language server failure cannot change a successful build.
async function refreshIndex(env, { container, scheme, configuration, destination }, { root, sdk, derivedDataPath, shouldClean }) {
	try {
		await env.syncProducts?.({ workspaceRoot: root, xcworkspace: container.path, scheme, configuration, sdk, catalyst: destination.type === 'macCatalyst', shouldClean, derivedDataPath });
	} catch {
		env.output.appendLine('Could not refresh the Swift index.');
	}
}

const SQLITE = '/usr/bin/sqlite3';

/** Waits while a build of Xcode, xcodebuild or the Swift index holds the database of one of the folders. */
async function waitUntilIdle(env, folders, signal) {
	const result = await ui.waitForBuilds(env, async ({ onStderr }) => {
		for (const file of await derivedData.databases(folders)) {
			const { stderr } = await ui.runner(env, signal).capture(SQLITE, ['-readonly', file, 'SELECT 1 FROM sqlite_master LIMIT 1'], {});
			if (/database is locked/.test(stderr)) {
				onStderr(`build database "${file}": database is locked`);
				return { code: 1, aborted: signal.aborted };
			}
		}
		return { code: 0, aborted: signal.aborted };
	}, { signal });
	if (!result.aborted && result.code !== 0) throw new Error('A build still uses the build folder. Stop it, then clean again.');
	return !result.aborted;
}

const describe = items => items.map(item => `${item.path}: ${item.reason}`).join('\n');

/**
 * Xcode's Clean Build Folder: deletes the derived data of the projects at `paths`, after a question. Resolves to true
 * when nothing is left to clean, and to false when the user chose Cancel or was told why the folder stays.
 */
async function cleanFolder(env, paths) {
	if (!(await ui.requireTrust())) return false;
	const workspaceFolders = (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.fsPath);
	const selected = env.container?.path;
	const containers = [];
	for (const file of Array.isArray(paths) ? paths : selected ? [selected] : []) {
		const checked = absolutePath(file);
		if (checked && /\.(?:xcodeproj|xcworkspace)$/.test(checked) && await insideWorkspace(checked, workspaceFolders)) containers.push(checked);
	}
	if (vscode.env?.remoteName || containers.length === 0) throw new Error('Choose a local Xcode workspace or project.');
	const title = path.basename(containers[0]);
	// A generated workspace above the project is what builds it.
	if (selected && !containers.includes(selected) && containers.some(file => containsPath(path.dirname(selected), path.dirname(file)))) containers.push(selected);
	const configured = containers.includes(selected) ? configuredArguments(env, vscode.workspace.getConfiguration('sweetpad.build')).derivedDataPath : undefined;
	const tools = ui.runner(env);
	const locate = async () => {
		const custom = await tools.capture('/usr/bin/defaults', ['read', 'com.apple.dt.Xcode', 'IDECustomDerivedDataLocation'], {});
		return derivedData.locate({
			containers, workspaceFolders, configured, home: os.homedir(), custom: custom.code === 0 ? custom.stdout.trim() : undefined,
			readBinary: async file => (await tools.capture('/usr/bin/plutil', ['-extract', 'WorkspacePath', 'raw', '-o', '-', file], {})).stdout.trim(),
		});
	};
	const { folders, refused } = await locate();
	if (refused.length > 0) vscode.window.showWarningMessage(`Clean Build Folder left a folder in place. ${describe(refused)}`);
	if (folders.length === 0) {
		if (refused.length > 0) return false;
		vscode.window.showInformationMessage(`${title} has no build folder to clean.`);
		return true;
	}
	const confirm = 'Delete';
	if (await vscode.window.showWarningMessage(`Delete the build folder of ${title}?`, { modal: true, detail: `${folders.join('\n')}\n\nThis cannot be undone. The next build starts from the beginning.` }, confirm) !== confirm) return false;
	return ui.withProgress(env, 'Xcode: Clean Build Folder', async signal => {
		if (!await waitUntilIdle(env, folders, signal) || !vscode.workspace.isTrusted) return false;
		// The question and the wait take time: only what is still allowed goes.
		const now = new Set((await locate()).folders);
		for (const folder of folders) {
			if (signal.aborted) return false;
			if (!now.has(folder)) continue;
			env.output.appendLine(`Delete ${folder}`);
			await derivedData.remove(folder);
		}
		const selection = containers.includes(selected) && env.container?.path === selected ? ui.currentSelection(env) : undefined;
		const sdk = selection?.missing.length === 0 ? destinationSDK(selection.destination) : undefined;
		if (sdk) await refreshIndex(env, { ...selection, container: env.container }, { root: env.root, sdk, derivedDataPath: configured, shouldClean: true });
		vscode.window.showInformationMessage(`Deleted the build folder of ${title}.`);
		return true;
	});
}

module.exports = { configuredOptions, deviceOf, perform, cleanFolder };
