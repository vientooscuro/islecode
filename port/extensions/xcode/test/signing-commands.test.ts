import { expect, mock, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { workCopy } from './helpers';
import { state, reset, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);

function setup() {
	reset();
	const w = workCopy({ plain: true });
	state.folders = [w.dir];
	const env = { context: { extensionUri: vscode.Uri.file('/extension') }, running: new Set(), output: { appendLine() {} } };
	require('../signing').register(env);
	const element = { type: 'target', project: w.model(), target: { name: 'GroupsApp' } };
	return { w, command: (name: string) => state.registered.get(`rscode.xcode.${name}`)!(element) };
}

test('the signing panel reads the current project and distinguishes missing entitlements from an empty file', async () => {
	const { w, command } = setup();
	const profiles = require('../lib/profiles');
	const dirs = profiles.profileDirs;
	profiles.profileDirs = () => [];
	try {
		await command('signing');
		const panel = state.panels[0];
		await panel.receive({ type: 'ready' });
		expect(panel.posted.at(-1).profiles).toBeUndefined();
		writeFileSync(w.file, w.text().replaceAll('PRODUCT_BUNDLE_IDENTIFIER = dev.rscode.groups.app;', 'PRODUCT_BUNDLE_IDENTIFIER = dev.example.changed;\n\t\t\t\tCODE_SIGN_ENTITLEMENTS = "$(SRCROOT)/App/App.entitlements";'));
		await panel.receive({ type: 'readProfiles' });
		const read = panel.posted.at(-1);
		expect(read.state.configurations[0].entitlementsError).toContain('Cannot compare');
		expect(read.profiles.Debug.problems.join(' ')).toContain('dev.example.changed');
		w.write('App/App.entitlements', '<plist version="1.0"><dict><key>aps-environment</key><string>development</string></dict></plist>');
		await panel.receive({ type: 'readProfiles' });
		expect(panel.posted.at(-1).profiles.Debug.outside[0].key).toBe('keys');
		profiles.profileDirs = () => { throw new Error('Unavailable'); };
		await panel.receive({ type: 'readProfiles' });
		expect(panel.posted.at(-1)).toEqual({ type: 'failed', request: 'readProfiles' });
	} finally {
		profiles.profileDirs = dirs;
		state.panels[0]?.disposeHandlers.forEach((dispose: any) => dispose());
		rmSync(w.dir, { recursive: true, force: true });
		reset();
	}
});

test('registration needs a chosen physical device and a second confirmation before xcodebuild', async () => {
	const { w, command } = setup();
	const exec = require('../lib/exec');
	const deviceCommands = require('../device-commands');
	const { listDevices } = deviceCommands;
	const { run } = exec;
	const calls: string[][] = [];
	exec.run = async (_: string, args: string[]) => { calls.push(args); return { code: 0 }; };
	deviceCommands.listDevices = async () => ({ devices: [
		{ platform: 'iOS', name: 'Unpaired', udid: 'AA02', pairingState: 'unpaired' },
		{ platform: 'iOS', name: 'Phone', udid: 'AA01-BB02', pairingState: 'paired' },
	] });
	try {
		const update = () => command('updateProvisioningProfile');
		state.answer = (_: string, __: string, buttons: string[]) => buttons[1];
		await update();
		expect(state.messages.at(-1)).toContain('Register Phone');
		expect(calls).toEqual([]);
		state.answer = (_: string, __: string, buttons: string[]) => buttons.at(-1);
		await update();
		expect(calls[0]).toContain('id=AA01-BB02');
		expect(calls[0]).toContain('-allowProvisioningDeviceRegistration');
		state.answer = (_: string, __: string, buttons: string[]) => buttons[0];
		await update();
		expect(calls[1]).toContain('generic/platform=iOS');
		expect(calls[1]).not.toContain('-allowProvisioningDeviceRegistration');
	} finally {
		exec.run = run;
		deviceCommands.listDevices = listDevices;
		rmSync(w.dir, { recursive: true, force: true });
		reset();
	}
});

test('provisioning chooses the dedicated scheme before other schemes containing the target', async () => {
	const { w, command } = setup();
	const exec = require('../lib/exec');
	const { run } = exec;
	const calls: string[][] = [];
	exec.run = async (_: string, args: string[]) => { calls.push(args); return { code: 0 }; };
	try {
		const targets = w.model().targets.map(({ id, name }: any) => ({ id, name, product: name + '.app' }));
		const all = require('../lib/xcscheme').create({ container: 'GroupsApp.xcodeproj', targets });
		w.write('GroupsApp.xcodeproj/xcshareddata/xcschemes/All.xcscheme', all);
		state.answer = (kind: string) => kind === 'warning' ? 'Update Profile' : undefined;
		await command('updateProvisioningProfile');
		expect(calls[0][calls[0].indexOf('-scheme') + 1]).toBe('GroupsApp');
	} finally {
		exec.run = run;
		rmSync(w.dir, { recursive: true, force: true });
		reset();
	}
});
