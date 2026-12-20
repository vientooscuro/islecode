import { expect, mock, test } from 'bun:test';
const adapter = require('./sweetpad-destination');

test('SweetPad status items share real choices only while an Xcode project is open', async () => {
	const listeners = new Set<Function>();
	const seen: any[] = [];
	const api = {
		observeDestination(listener: Function) {
			listeners.add(listener);
			listener(undefined);
			return { dispose: () => listeners.delete(listener) };
		},
		syncBuildSelection(value: any) { seen.push(value); },
	};
	const vscode = { extensions: { getExtension: () => ({ activate: async () => api }) }, workspace: { isTrusted: true } };
	const status = () => ({ command: '', text: '', show() {}, dispose: mock(() => {}) });
	const first = status(), second = status();
	const phone = { id: 'iosdevice-Phone', type: 'iOSDevice', name: 'My Phone' };
	let scheme = 'Sample';
	const builds = { getDefaultSchemeForBuild: () => scheme };
	const report = { dispose: mock(() => {}) };
	const observe = mock(() => report);
	const a = adapter.scheme(vscode, first, builds, observe);
	const b = adapter(vscode, second, { getSelectedXcodeDestinationForBuild: () => phone });
	a.command = 'sweetpad.build.setDefaultScheme';
	a.text = 'Sample';
	b.command = 'sweetpad.destinations.select';
	b.text = 'My Phone';
	await Promise.resolve();
	expect(observe).toHaveBeenCalledWith(vscode, builds);
	expect(first.command).toBe('sweetpad.build.setDefaultScheme');
	expect(seen).toHaveLength(0);
	const update = (value: any) => listeners.forEach(listener => listener(value));
	update({ mac: 'macCatalyst' });
	expect(first.command).toBe('rscode.xcode.chooseScheme');
	expect(second.command).toBe('rscode.xcode.chooseDestination');
	expect(second.text).toBe('$(device-desktop) Mac Catalyst');
	expect(seen).toEqual([{ scheme }, { destination: phone }]);
	update({});
	expect(second.text).toBe('My Phone');
	expect(seen).toHaveLength(2);
	b.text = '$(sweetpad-device-mobile-check) iosdevice-00000000-0000000000000001';
	expect(second.text).toBe('$(sweetpad-device-mobile-question) Choose Destination');
	update({ label: 'Lab Phone' });
	expect(second.text).toBe('$(sweetpad-device-mobile-check) Lab Phone');
	expect(first.text).toBe('Sample');
	scheme = 'Another';
	a.text = 'Updated';
	expect(seen.at(-1)).toEqual({ scheme: 'Another' });
	update(undefined);
	expect(first.command).toBe('sweetpad.build.setDefaultScheme');
	expect(second.command).toBe('sweetpad.destinations.select');
	a.dispose();
	b.dispose();
	expect(listeners.size).toBe(0);
	expect(report.dispose).toHaveBeenCalledTimes(1);
	expect(second.dispose).toHaveBeenCalledTimes(1);
});

test('SweetPad workspace and configuration updates are reported even when scheme names stay the same', async () => {
	const { EventEmitter } = require('node:events');
	const emitter = new EventEmitter();
	const state: any = {
		'build.xcodeWorkspacePath': '/A.xcworkspace',
		'build.xcodeConfigurationByScheme': { '/A.xcworkspace': { Demo: 'Alpha' }, '/B.xcworkspace': { Demo: 'Beta' } },
	};
	const manager = { emitter, workspaceState: { get: (key: string) => state[key] }, getDefaultSchemeForBuild: () => 'Demo' };
	const seen: any[] = [];
	const api = {
		observeDestination(listener: Function) { listener({}); return { dispose() {} }; },
		syncBuildSelection(value: any) { seen.push(value); },
	};
	const vscode = { extensions: { getExtension: () => ({ activate: async () => api }) }, workspace: { isTrusted: true } };
	const proxy = adapter.scheme(vscode, { dispose() {} }, manager);
	await Promise.resolve();
	expect(seen.at(-1)).toMatchObject({ workspacePath: '/A.xcworkspace', scheme: 'Demo', configuration: 'Alpha' });
	state['build.xcodeWorkspacePath'] = '/B.xcworkspace';
	emitter.emit('refreshSchemesCompleted', [{ name: 'Demo' }]);
	expect(seen.at(-1)).toMatchObject({ workspacePath: '/B.xcworkspace', scheme: 'Demo', configuration: 'Beta', schemes: ['Demo'] });
	delete state['build.xcodeConfigurationByScheme']['/B.xcworkspace'];
	emitter.emit('defaultConfigurationForBuildUpdated');
	expect(seen.at(-1).configuration).toBeUndefined();
	proxy.dispose();
	expect(emitter.listenerCount('defaultConfigurationForBuildUpdated')).toBe(0);
	expect(emitter.listenerCount('refreshSchemesCompleted')).toBe(0);
});
