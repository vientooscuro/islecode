'use strict';
// Who signs a build that lets xcodebuild change the account: a complete API key, else the Apple Account of the app, else
// Xcode's own account as before. With the app's account the build gets an xcconfig instead of -allowProvisioningUpdates;
// the certificate, the profiles and every question are the app's (native/crates/app/src/workbench/xcode_signing.rs).
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { keySettings, withKey } = require('./lib/archive');
const { signedTargets, withDependencies, foreignProducts, actionsOf, settingsArgs, sharedArgs, takeXcconfig, xcconfig } = require('./lib/signing-build');
const { load } = require('./lib/pbxproj');
const { selectionArgs, destinationSDK } = require('./lib/xcodebuild');
const { insideWorkspace } = require('./lib/safe');
const ui = require('./ui');

const UPDATES = '-allowProvisioningUpdates';
const VARIABLE = 'XCODE_XCCONFIG_FILE';
const DAY = 24 * 60 * 60 * 1000;

const cancelled = () => Object.assign(new Error('Cancelled'), { name: 'AbortError' });
const folders = () => (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.fsPath);

async function hasAccount() {
	// An app without the command, or without an answer, leaves the build as it was.
	return await vscode.commands.executeCommand('_rscode.xcode.signingSource').then(undefined, () => undefined) === 'account';
}

async function printSettings(env, args, { signal, environment }) {
	const result = await ui.runner(env, signal).capture('xcodebuild', args, { cwd: env.root, env: environment });
	if (result.aborted || signal?.aborted) throw cancelled();
	if (result.code !== 0) throw new Error(`Could not read the signing settings: ${result.stderr.trim().split('\n').at(-1)}`);
	return result.stdout;
}

/**
 * The targets of the build that need a profile, and the embedded products of other projects. A scheme prints only its own
 * targets, so the ones they depend on are asked for.
 */
async function targetsOf(env, args, options) {
	const text = await printSettings(env, settingsArgs(args), options);
	const entries = JSON.parse(text);
	const found = new Map(signedTargets(text).map(target => [target.project + '\0' + target.target, target]));
	const foreign = [];
	for (const [project, own] of Map.groupBy(entries, entry => entry.buildSettings?.PROJECT_FILE_PATH)) {
		if (!project || !await insideWorkspace(project, folders())) continue;
		const loaded = load(await fs.readFile(path.join(project, 'project.pbxproj'), 'utf8'), project);
		const names = own.map(entry => entry.target);
		const all = withDependencies(loaded, names);
		foreign.push(...foreignProducts(loaded, all));
		const more = all.filter(name => !names.includes(name));
		if (more.length === 0) continue;
		const { CONFIGURATION, PLATFORM_NAME } = own[0].buildSettings;
		const printed = await printSettings(env, ['-project', project, ...more.flatMap(name => ['-target', name]), '-configuration', CONFIGURATION, '-sdk', PLATFORM_NAME, ...sharedArgs(args), '-showBuildSettings', '-json'], options);
		for (const target of signedTargets(printed)) found.set(target.project + '\0' + target.target, target);
	}
	return { targets: [...found.values()], foreign };
}

/** The file has nothing secret. Its name is its content, so a session that starts later still finds it. */
async function writeXcconfig(env, text) {
	const folder = path.join(env.context.globalStorageUri.fsPath, 'signing');
	await fs.mkdir(folder, { recursive: true });
	for (const name of await fs.readdir(folder)) {
		const old = path.join(folder, name);
		const info = await fs.stat(old).catch(() => undefined);
		if (info && Date.now() - info.mtimeMs > DAY) await fs.rm(old, { force: true });
	}
	const file = path.join(folder, `${crypto.createHash('sha256').update(text).digest('hex').slice(0, 32)}.xcconfig`);
	await fs.writeFile(file, text);
	return file;
}

/** What a destination is signed for: a device, nothing on a simulator, the Mac, or undefined for one that is not known. */
function platformOf(destination) {
	const sdk = destination && destinationSDK(destination);
	return !sdk ? undefined : sdk.endsWith('simulator') ? 'simulator' : sdk === 'macosx' ? 'mac' : 'device';
}

/**
 * A build as its source of signing wants it: { args, env }, where `env` holds the variables to set over the build's own.
 * `destination` is the one of the picker, as the arguments do not tell a simulator from a device. `selection` completes
 * arguments that name no scheme, `device` is { name, udid } or undefined for any, `environment` is what xcodebuild runs
 * with, and `fixedEnvironment` says that the caller cannot change it.
 * Throws an AbortError when the user chose Cancel, and an error with the reason for an incomplete API key.
 */
async function signBuild(env, args, { destination, device, selection, signal, environment = process.env, fixedEnvironment } = {}) {
	const plain = { args, env: {} };
	const platform = platformOf(destination);
	// Nothing is signed for a team here, so neither the key nor the account has a part in it.
	if (!args.includes(UPDATES) || platform === 'simulator' || actionsOf(args).every(action => action === 'clean') && actionsOf(args).length > 0) return plain;
	const line = text => env.output.appendLine(text);
	const log = source => line(`Signing with the ${source}.`);
	const key = withKey(args, keySettings(vscode.workspace.getConfiguration('rscode.xcode.distribution')));
	if (key.error) throw new Error(key.error);
	if (key.source !== 'Xcode account' || platform !== 'device' || !await hasAccount()) {
		if (key.source) log(key.source);
		return { args: key.args, env: {} };
	}
	const xcode = reason => {
		line(reason);
		log('Xcode account');
		return plain;
	};
	const variable = environment[VARIABLE];
	if (variable && fixedEnvironment) return xcode(`${VARIABLE} is set, which stands over the signing of the Apple Account and cannot be taken from this session.`);
	const { targets, foreign } = await targetsOf(env, [...(selection ? selectionArgs(selection, args) : []), ...args], { signal, environment });
	if (targets.some(target => target.manual)) {
		line('The project signs manually, and stays as it is.');
		return plain;
	}
	if (targets.length === 0) return xcode('No target of the build needs a provisioning profile that the Apple Account can make.');
	if (foreign.length > 0) return xcode(`Another project makes ${foreign.join(', ')}, which the Apple Account cannot sign from here.`);
	const teams = [...new Set(targets.map(target => target.team))];
	const tv = targets.filter(target => target.platform === 'appletvos').length;
	if (teams.length > 1 || tv && tv < targets.length) return xcode('The targets have several teams or platforms, which the Apple Account cannot sign in one build.');
	// The build's own destination is the device that has to be in the profile.
	const id = /(?:^|,)id=([^,]+)/.exec(args[args.indexOf('-destination') + 1] ?? '')?.[1];
	const answer = await vscode.commands.executeCommand('_rscode.xcode.prepareSigning', {
		team: teams[0], platform: tv ? 'appletvos' : 'iphoneos', device: device && { name: device.name, udid: id ?? device.udid },
		targets: targets.map(({ bundleId, setting, entitlements, appClip }) => ({ bundleId, setting, entitlements, appClip })),
	});
	// The app has shown why.
	if (signal?.aborted || !answer || answer.canceled || answer.failed) throw cancelled();
	if (answer.source !== 'account') return xcode(answer.reason === 'team' ? 'The signed-in Apple Account is not in the team of the project.' : 'The Apple Account does not sign this build.');
	const own = takeXcconfig(args.filter(arg => arg !== UPDATES));
	const includes = [own.file, variable].filter(Boolean).map(file => path.resolve(env.root, file));
	const file = await writeXcconfig(env, xcconfig({ ...answer, includes }));
	log('signed-in Apple Account');
	// The variable stands over -xcconfig. It then names our file, which includes the user's, and once is enough:
	// a second time would repeat every $(inherited) of it.
	return variable ? { args: own.args, env: { [VARIABLE]: file } } : { args: ['-xcconfig', file, ...own.args], env: {} };
}

module.exports = { signBuild, hasAccount, platformOf };
