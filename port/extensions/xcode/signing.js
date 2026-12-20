'use strict';
// The Signing view of a target (a webview), Create or Update Provisioning Profile, and the offer after a capability edit.
// Profiles are decoded with `security cms -D -i` only when the user presses Read Profiles; nothing of them is logged.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const exec = require('./lib/exec');
const profiles = require('./lib/profiles');
const provisioning = require('./lib/provisioning');
const view = require('./lib/signing-view');
const xmlplist = require('./lib/xmlplist');
const { settingPath } = require('./lib/settings-session');
const { loadXcconfig } = require('./lib/build-settings');
const { page, makeNonce } = require('./lib/webview-page');
const { insideWorkspace } = require('./lib/safe');
const { allProjects, folders } = require('./project-edit');
const { projects: cacheOf } = require('./tree');
const { schemeFiles } = require('./targets');
const { navigate, projectLabel } = require('./target-settings');
const xcscheme = require('./lib/xcscheme');
const ui = require('./ui');

const SECURITY = '/usr/bin/security';
const open = new Map();

const readInside = async file => ((await insideWorkspace(file, folders())) ? fs.readFile(file, 'utf8').catch(() => undefined) : undefined);
const allowsProvisioning = () => vscode.workspace.getConfiguration('sweetpad.build').get('allowProvisioningUpdates') !== false;

async function targetOf(env, element) {
	if (element?.type === 'target') {
		return { project: element.project, name: element.target.name };
	}
	const projects = await allProjects(env);
	const items = projects.flatMap(project => project.targets.filter(target => target.isa === 'PBXNativeTarget').map(target => ({ label: target.name, description: projects.length > 1 ? project.name : undefined, project, name: target.name })));
	return vscode.window.showQuickPick(items, { title: 'Signing', placeHolder: 'Choose a target' });
}

async function loadState(env, projectPath, targetName) {
	if (!(await insideWorkspace(projectPath, folders()))) throw new Error('The project is outside the workspace folders.');
	const cache = cacheOf(env);
	cache.invalidate(projectPath);
	const { project } = await cache.get(projectPath);
	const target = project?.targets.find(item => item.name === targetName);
	if (!target) {
		throw new Error(`${targetName} is no longer in the project.`);
	}
	const external = {};
	for (const config of [...project.configurations(), ...project.configurations(target.id)]) {
		if (config.xcconfig && !external[config.xcconfig]) {
			external[config.xcconfig] = await loadXcconfig(config.xcconfig, readInside);
		}
	}
	const configurations = view.configurationsOf(project, target, external);
	const entitlements = Object.create(null);
	for (const config of configurations) {
		if (config.entitlementsFile && entitlements[config.entitlementsFile] === undefined) {
			const file = settingPath(project, target, config.entitlementsFile);
			const text = file && await readInside(file);
			try {
				if (!text) throw new Error('Missing entitlements');
				const root = xmlplist.parse(text).root;
				if (root.t !== 'dict') throw new Error('Invalid entitlements');
				entitlements[config.entitlementsFile] = xmlplist.toJs(root);
			} catch {
				config.entitlementsError = `Cannot compare entitlements. Check the path and contents of ${config.entitlementsFile}.`;
			}
		}
	}
	return { project, target, configurations, entitlements };
}

// Explicit action: decodes every installed profile with the system tool and keeps only the summaries.
async function readProfiles(env) {
	const found = [];
	for (const dir of profiles.profileDirs(os.homedir())) {
		const names = (await fs.readdir(dir).catch(() => [])).filter(profiles.isProfileFile);
		for (let i = 0; i < names.length; i += 4) {
			await Promise.all(names.slice(i, i + 4).map(async name => {
				const result = await exec.capture(SECURITY, ['cms', '-D', '-i', path.join(dir, name)], {});
				if (result.code === 0) {
					try {
						found.push(profiles.summarize(result.stdout));
					} catch {}
				}
			}));
		}
	}
	return found;
}

async function refresh(entry) {
	try {
		await entry.post();
	} catch (error) {
		// A refresh failure must not turn an already committed settings edit into a failed edit.
		vscode.window.showErrorMessage(error.message);
	}
}

async function refreshSigning(projectPath) {
	const visible = [...open.values()].filter(entry => entry.projectPath === projectPath && entry.panel.visible);
	await Promise.all(visible.map(refresh));
}

async function openSigning(env, projectPath, targetName, context) {
	const key = JSON.stringify([projectPath, targetName]);
	const existing = open.get(key);
	if (existing) {
		existing.panel.reveal();
		// A visible panel keeps its webview and sends no second ready message.
		return refresh(existing);
	}
	const folder = vscode.Uri.joinPath(context.extensionUri, 'webview');
	const panel = vscode.window.createWebviewPanel('rscode.xcode.signing', `${targetName} Signing`, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [folder], retainContextWhenHidden: false });
	panel.iconPath = vscode.Uri.joinPath(folder, 'ui', 'signing.svg');
	const { webview } = panel;
	const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(folder, file)).toString();
	webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('signing.js'), styleUri: uri('signing.css'), title: `${targetName} Signing` });
	let found;
	let revision = 0;
	const post = async () => {
		const current = ++revision;
		const loaded = await loadState(env, projectPath, targetName);
		if (current !== revision) return;
		const assessed = found && Object.fromEntries(loaded.configurations.map(config => {
			const assessment = view.assess(config, loaded.entitlements[config.entitlementsFile], found);
			assessment.outside = assessment.outside.map(item => ({ ...item, key: linkKey(item.link) }));
			return [config.name, assessment];
		}));
		const targets = loaded.project.targets.filter(item => item.isa === 'PBXNativeTarget').map(item => item.name);
		await webview.postMessage({ type: 'state', state: { project: projectLabel(projectPath), target: targetName, targets, configurations: loaded.configurations }, profiles: assessed });
	};
	open.set(key, { projectPath, panel, post });
	const subscription = webview.onDidReceiveMessage(async message => {
		try {
			switch (message?.type) {
				case 'switchTarget':
					await navigate(env, projectPath, message.target, 'signing');
					break;
				case 'openSettings':
					await navigate(env, projectPath, targetName, 'settings');
					break;
				case 'ready':
					await post();
					break;
				case 'readProfiles': {
					found = await readProfiles(env);
					await post();
					break;
				}
				case 'listIdentities': {
					const result = await ui.runner(env).capture(SECURITY, ['find-identity', '-v', '-p', 'codesigning'], {});
					webview.postMessage({ type: 'identities', lines: result.stdout.split('\n').map(line => line.trim()).filter(Boolean) });
					break;
				}
				case 'update':
					await updateProfile(env, { type: 'target', project: { path: projectPath }, target: { name: targetName } });
					break;
				case 'openLink': {
					const link = typeof message.key === 'string' ? provisioning.LINKS[message.key] : undefined;
					if (typeof link === 'string') {
						await vscode.env.openExternal(vscode.Uri.parse(link));
					}
					break;
				}
				default:
					break;
			}
		} catch (error) {
			if (message?.type === 'readProfiles' || message?.type === 'listIdentities') {
				webview.postMessage({ type: 'failed', request: message.type });
			}
			vscode.window.showErrorMessage(error.message);
		}
	});
	panel.onDidDispose(() => {
		revision++;
		open.delete(key);
		subscription.dispose();
	});
}

const linkKey = link => Object.entries(provisioning.LINKS).find(([, value]) => value === link)?.[0];

async function signing(env, element) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const choice = await targetOf(env, element);
	if (choice) {
		await openSigning(env, choice.project.path, choice.name, env.context);
	}
}

// Prefer the narrowest scheme, independent of directory order. Implicit schemes have the target's name.
async function schemeFor(project, target) {
	const files = await schemeFiles(project);
	const named = files.map(file => ({ name: path.basename(file.path, '.xcscheme'), targets: xcscheme.read(file.text ?? '').buildTargets }));
	const matches = named.filter(item => item.targets.some(entry => entry.id === target.id));
	matches.sort((a, b) => a.targets.length - b.targets.length || Number(b.name === target.name) - Number(a.name === target.name) || a.name.localeCompare(b.name));
	const selected = matches[0];
	const name = selected?.name ?? target.name;
	if (named.some(item => item.name === name && item !== selected)) {
		throw new Error(`The scheme ${name} is ambiguous or builds a different target. Choose a unique scheme in Manage Schemes.`);
	}
	return { scheme: name, additionalTargets: selected?.targets.filter(entry => entry.id !== target.id).map(entry => entry.name) ?? [] };
}

async function updateProfile(env, element) {
	if (!(await ui.requireTrust())) {
		return;
	}
	const choice = await targetOf(env, element);
	if (!choice) {
		return;
	}
	const state = await loadState(env, choice.project.path, choice.name);
	const config = state.configurations.length > 1 ? (await vscode.window.showQuickPick(state.configurations.map(item => ({ label: item.name, config: item })), { title: 'Configuration' }))?.config : state.configurations[0];
	if (!config) {
		return;
	}
	if (config.entitlementsError || !config.signingAllowed) {
		vscode.window.showErrorMessage(config.entitlementsError ?? 'Signing is disabled for this configuration.');
		return;
	}
	const entitlements = state.entitlements[config.entitlementsFile] ?? {};
	const outside = provisioning.outsideXcodebuild(entitlements);
	const settings = vscode.workspace.getConfiguration('rscode.xcode.distribution');
	const key = { path: settings.get('apiKeyPath'), id: settings.get('apiKeyId'), issuer: settings.get('apiKeyIssuerId') };
	const probe = provisioning.updateArgs({ project: state.project.path, scheme: 'x', key, provisioning: allowsProvisioning() });
	if (probe.error) {
		vscode.window.showErrorMessage(probe.error);
		return;
	}
	const capabilities = Object.keys(entitlements).filter(item => item.startsWith('com.apple.') || item === 'aps-environment').map(item => item.replace(/^com\.apple\.(developer\.)?/, ''));
	const { scheme, additionalTargets } = await schemeFor(state.project, state.target);
	const confirmation = { scheme, additionalTargets, target: choice.name, bundleId: config.bundleId, team: config.team, capabilities, source: probe.source, outside };
	const detail = provisioning.confirmation({ ...confirmation, register: false });
	const plain = 'Update Profile';
	const register = 'Choose Device to Register...';
	const buttons = config.platform === 'macOS' ? [plain] : [plain, register];
	const answer = await vscode.window.showWarningMessage(`Create or update the provisioning profile of ${choice.name}?`, { modal: true, detail }, ...buttons);
	if (!buttons.includes(answer)) return;

	let deviceId;
	if (answer === register) {
		const listed = await require('./device-commands').listDevices(ui.runner(env));
		const { readiness } = require('./lib/devices');
		const devices = (listed.devices ?? []).filter(device => device.platform === config.platform && device.udid && readiness(device).ready);
		if (!devices.length) {
			vscode.window.showErrorMessage(listed.error ?? `Connect a paired ${config.platform} device with Developer Mode enabled.`);
			return;
		}
		const picked = await vscode.window.showQuickPick(devices.map(device => ({ label: device.name, description: `${device.model} · ${device.udid}`, device })), { title: 'Choose Device to Register' });
		if (!picked) return;
		deviceId = picked.device.udid;
		const confirm = 'Update Profile and Register Device';
		const deviceName = `${picked.label}, ${deviceId}`;
		const registration = provisioning.confirmation({ ...confirmation, register: true, deviceName });
		if (await vscode.window.showWarningMessage(`Register ${picked.label} and update the profile?`, { modal: true, detail: registration }, confirm) !== confirm) return;
	}
	const plan = provisioning.updateArgs({ project: state.project.path, scheme, configuration: config.name, platform: config.platform, register: answer === register, deviceId, key, provisioning: allowsProvisioning() });
	if (plan.error) {
		vscode.window.showErrorMessage(plan.error);
		return;
	}
	let output = '';
	const collect = line => {
		output = `${output}${line}\n`.slice(-262144);
		env.output.appendLine(line);
	};
	const result = await ui.withProgress(env, `Updating the provisioning profile of ${choice.name}`, signal => ui.waitForBuilds(env, options => exec.run(ui.tool('xcodebuild'), plan.args, options), { cwd: state.project.dir, signal, onStdout: collect, onStderr: collect }));
	if (result.aborted) {
		return;
	}
	if (result.code === 0) {
		vscode.window.showInformationMessage(`Signing of ${choice.name} succeeded. Read the profiles in the Signing view to see what changed.`, 'Open Signing').then(next => next === 'Open Signing' && openSigning(env, choice.project.path, choice.name, env.context));
		return;
	}
	const cause = provisioning.explain(output);
	const actions = cause?.link ? ['Open the Page'] : [];
	const text = cause ? `${cause.title}. ${cause.next}` : `xcodebuild stopped with exit ${result.code}. See the Xcode output.`;
	if ((await vscode.window.showErrorMessage(text, ...actions)) === 'Open the Page') {
		await vscode.env.openExternal(vscode.Uri.parse(cause.link));
	}
}

/** After a capability edit: offers the command. Called by the Target Settings session. */
function offerAfterCapability(env, projectPath, targetName, label) {
	const update = 'Update Provisioning Profile...';
	vscode.window.showInformationMessage(`${label} of ${targetName} was written. The next device build needs a profile that includes it.`, update, 'Open Signing').then(choice => {
		if (choice === update) {
			vscode.commands.executeCommand('rscode.xcode.updateProvisioningProfile', { type: 'target', project: { path: projectPath }, target: { name: targetName } });
		} else if (choice === 'Open Signing') {
			vscode.commands.executeCommand('rscode.xcode.signing', { type: 'target', project: { path: projectPath }, target: { name: targetName } });
		}
	});
}

function register(env) {
	const commands = { signing, updateProvisioningProfile: updateProfile };
	return Object.entries(commands).map(([name, handler]) => vscode.commands.registerCommand(`rscode.xcode.${name}`, (...args) => handler(env, args[0])));
}

module.exports = { register, offerAfterCapability, openSigning, refreshSigning };
