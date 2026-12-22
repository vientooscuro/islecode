'use strict';
// Who signs a build that lets xcodebuild change the account: a complete API key, else the Apple Account of the app, else
// Xcode's own account as before. With the app's account the build gets an xcconfig instead of -allowProvisioningUpdates;
// the certificate, the profiles and every question are the app's (native/crates/app/src/workbench/xcode_signing.rs).
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { keySettings, withKey } = require('./lib/archive');
const { signedTargets, withDependencies, settingsArgs, takeXcconfig, xcconfig } = require('./lib/signing-build');
const { load } = require('./lib/pbxproj');
const { selectionArgs } = require('./lib/xcodebuild');
const { insideWorkspace } = require('./lib/safe');
const ui = require('./ui');

const UPDATES = '-allowProvisioningUpdates';
const DAY = 24 * 60 * 60 * 1000;

const cancelled = () => Object.assign(new Error('Cancelled'), { name: 'AbortError' });
const folders = () => (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.fsPath);

async function hasAccount() {
	// An app without the command, or without an answer, leaves the build as it was.
	return await vscode.commands.executeCommand('_rscode.xcode.signingSource').then(undefined, () => undefined) === 'account';
}

async function printSettings(env, args, signal) {
	const result = await ui.runner(env, signal).capture('xcodebuild', args, { cwd: env.root });
	if (result.aborted || signal?.aborted) throw cancelled();
	if (result.code !== 0) throw new Error(`Could not read the signing settings: ${result.stderr.trim().split('\n').at(-1)}`);
	return result.stdout;
}

/** The targets of the build that need a profile. A scheme prints only its own, so the ones they depend on are asked for. */
async function targetsOf(env, args, signal) {
	const text = await printSettings(env, settingsArgs(args), signal);
	const entries = JSON.parse(text);
	const found = new Map(signedTargets(text).map(target => [target.project + '\0' + target.target, target]));
	const projects = Map.groupBy(entries, entry => entry.buildSettings?.PROJECT_FILE_PATH);
	const { file } = takeXcconfig(args);
	for (const [project, own] of projects) {
		if (!project || !await insideWorkspace(project, folders())) continue;
		const loaded = load(await fs.readFile(path.join(project, 'project.pbxproj'), 'utf8'), project);
		const names = own.map(entry => entry.target);
		const more = withDependencies(loaded, names).filter(name => !names.includes(name));
		if (more.length === 0) continue;
		const { CONFIGURATION, PLATFORM_NAME } = own[0].buildSettings;
		const printed = await printSettings(env, ['-project', project, ...more.flatMap(name => ['-target', name]), '-configuration', CONFIGURATION, '-sdk', PLATFORM_NAME, ...(file ? ['-xcconfig', file] : []), '-showBuildSettings', '-json'], signal);
		for (const target of signedTargets(printed)) found.set(target.project + '\0' + target.target, target);
	}
	return [...found.values()];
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

/**
 * The arguments of a build as its source of signing wants them. `selection` completes arguments that name no scheme. `device` is { name, udid }, or undefined for any device.
 * Throws an AbortError when the user chose Cancel, and an error with the reason for an incomplete API key.
 */
async function signBuild(env, args, { device, selection, signal } = {}) {
	const log = source => env.output.appendLine(`Signing with the ${source}.`);
	const key = withKey(args, keySettings(vscode.workspace.getConfiguration('rscode.xcode.distribution')));
	if (key.error) throw new Error(key.error);
	if (key.source !== 'Xcode account' || !await hasAccount()) {
		if (key.source) log(key.source);
		return key.args;
	}
	const targets = await targetsOf(env, [...(selection ? selectionArgs(selection, args) : []), ...args], signal);
	if (targets.length === 0 || targets.some(target => target.manual)) {
		env.output.appendLine(targets.length === 0 ? 'No target of the build needs a provisioning profile.' : 'The project signs manually, and stays as it is.');
		return args;
	}
	const teams = [...new Set(targets.map(target => target.team))];
	const tv = targets.filter(target => target.platform === 'appletvos').length;
	if (teams.length > 1 || tv && tv < targets.length) {
		env.output.appendLine('The targets have several teams or platforms, which the Apple Account cannot sign in one build.');
		log('Xcode account');
		return args;
	}
	// The build's own destination is the device that has to be in the profile.
	const id = /(?:^|,)id=([^,]+)/.exec(args[args.indexOf('-destination') + 1] ?? '')?.[1];
	const answer = await vscode.commands.executeCommand('_rscode.xcode.prepareSigning', {
		team: teams[0], platform: tv ? 'appletvos' : 'iphoneos', device: device && { name: device.name, udid: id ?? device.udid },
		targets: targets.map(({ bundleId, setting, entitlements }) => ({ bundleId, setting, entitlements })),
	});
	if (signal?.aborted || answer?.canceled || !answer) throw cancelled();
	if (answer.source !== 'account') {
		log('Xcode account');
		return args;
	}
	const own = takeXcconfig(args.filter(arg => arg !== UPDATES));
	const includes = [process.env.XCODE_XCCONFIG_FILE, own.file].filter(Boolean).map(file => path.resolve(env.root, file));
	const file = await writeXcconfig(env, xcconfig({ ...answer, includes }));
	log('signed-in Apple Account');
	return ['-xcconfig', file, ...own.args];
}

module.exports = { signBuild, hasAccount };
