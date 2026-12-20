'use strict';
const vscode = require('vscode');
const ui = require('./ui');
const exec = require('./lib/exec');
const diagnostics = require('./lib/diagnostics');
const { selectionArgs, report, destinationLabel, destinationSDK } = require('./lib/xcodebuild');
const { isMac } = require('./lib/selection');

function configuredOptions(env, selection) {
	const settings = vscode.workspace.getConfiguration('sweetpad.build');
	const arch = settings.get('arch');
	const environment = settings.get('env');
	const args = ui.extraBuildArgs(settings);
	const extra = [];
	let derivedDataPath = ui.derivedDataPath(env);
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === '-derivedDataPath') {
			if (args[index + 1]) derivedDataPath = require('node:path').resolve(env.root, args[++index]);
		} else if (['-project', '-workspace', '-scheme', '-configuration', '-destination'].includes(arg)) {
			// The picker and the journal describe this exact invocation.
			index++;
		} else if (arg !== 'build' && arg !== 'clean') {
			extra.push(arg);
		}
	}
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

async function perform(env, action) {
	if (!(await ui.requireTrust())) return;
	const { root, container } = env;
	if (!container && vscode.workspace.getConfiguration('sweetpad.build').get('xcodeWorkspacePath')) {
		throw new Error('The configured Xcode workspace is unavailable. Check sweetpad.build.xcodeWorkspacePath.');
	}
	if (vscode.env?.remoteName || !root || !container) throw new Error('Choose a local Xcode workspace or project.');
	const current = () => vscode.workspace.isTrusted && env.root === root && env.container?.path === container.path;
	const title = action === 'clean' ? 'Clean' : 'Build';
	await ui.withProgress(env, 'Xcode: ' + title, async signal => {
		const selection = await ui.resolveSelection(env, { ask: true, signal, allowGeneric: true });
		if (!selection || selection.missing.length || signal.aborted || !current()) return;
		const { scheme, configuration, destination } = selection;
		const sdk = destinationSDK(destination);
		if (!sdk) throw new Error('Choose an Xcode destination for this scheme.');
		const { extra, env: environment, derivedDataPath } = configuredOptions(env, selection);
		const flags = action === 'build' ? diagnostics.buildFlags(await require('./mac').options(env, selection)) : [];
		if (signal.aborted || !current()) return;
		const target = { ...selection, container };
		if (action === 'build' && !extra.includes('-showBuildTimingSummary')) extra.push('-showBuildTimingSummary');
		const args = [...selectionArgs(target, extra), ...extra, ...flags, action];
		const log = line => env.output.appendLine(line);
		log(`${title} ${scheme} (${configuration}) · ${destinationLabel(destination)}`);
		const result = await ui.waitForBuilds(env, options => current() ? exec.run(ui.tool('xcodebuild'), args, options) : { code: null, aborted: true }, {
			cwd: root, signal, env: environment, onStdout: log, onStderr: log, report: report(action, target),
		});
		if (result.aborted || signal.aborted || !current()) return;
		if (result.code !== 0) throw new Error(`${title} failed. See Build Reports or the Xcode output.`);
		// The index bridge is optional. A language server failure cannot change a successful build.
		try {
			await env.syncProducts?.({ workspaceRoot: root, xcworkspace: container.path, scheme, configuration, sdk, catalyst: destination.type === 'macCatalyst', shouldClean: action === 'clean', derivedDataPath });
		} catch {
			log('Could not refresh the Swift index.');
		}
	});
}

module.exports = { perform };
