import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reset, state, vscode } from './vscode-mock';
import { fakeXcode } from './fake-xcode';

mock.module('vscode', () => vscode);
const extension = require('../extension');
const manifest = require('../package.json');

let dir: string;
let video: string;
let context: any;
let api: ReturnType<typeof fakeXcode>;

function activate(xcode = fakeXcode()) {
	api = xcode;
	state.xcode = { activate: async () => api };
	extension.activate(context);
}

beforeEach(() => {
	reset();
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simcam-ext-'));
	video = path.join(dir, 'face.mov');
	fs.writeFileSync(video, '');
	state.config['rscode.simCamera.video'] = video;
	context = { subscriptions: [] as any[], extensionPath: path.join(import.meta.dir, '..'), globalStorageUri: { fsPath: path.join(dir, 'store') } };
});
afterEach(async () => {
	await state.commands.get('rscode.simCamera.stop')?.();
	for (const subscription of context.subscriptions) subscription.dispose();
	fs.rmSync(dir, { recursive: true, force: true });
});

test('activation registers every contributed command and an idle status item', () => {
	activate();
	expect([...state.commands.keys()].sort()).toEqual(manifest.contributes.commands.map((command: any) => command.command).sort());
	expect(manifest.activationEvents.sort()).toEqual([...state.commands.keys()].map(id => `onCommand:${id}`).sort());
	expect(state.status.visible).toBe(false);
	expect(state.status.command).toBe('rscode.simCamera.controls');
});

test('Run with Simulator Camera launches the app and the status item controls the camera while it runs', async () => {
	activate();
	await state.commands.get('rscode.simCamera.run')!();
	expect(state.messages).toEqual([]);
	expect(api.launches).toHaveLength(1);
	expect(state.status).toMatchObject({ visible: true, text: '$(device-camera-video) face.mov' });
	expect(state.executed).toContainEqual(['setContext', 'rscode.simCamera.active', true]);
	expect(state.output).toContain('FIXTURE second=1 frames=30');
	const control = api.launches[0].env.SIMCTL_CHILD_RS_SIMCAM_CONTROL;

	state.picks.push(items => items.find((item: any) => item.label.includes('Pause')));
	await state.commands.get('rscode.simCamera.controls')!();
	expect(JSON.parse(fs.readFileSync(control, 'utf8')).paused).toBe(true);
	expect(state.status.text).toBe('$(debug-pause) face.mov');

	const other = path.join(dir, 'walk.mp4');
	state.openDialog = [{ fsPath: other }];
	await state.commands.get('rscode.simCamera.chooseVideo')!();
	expect(JSON.parse(fs.readFileSync(control, 'utf8')).video).toBe(other);
	expect(state.updates).toEqual([]);

	state.config['rscode.simCamera.fps'] = 15;
	state.configListeners.forEach(listener => listener({ affectsConfiguration: (section: string) => section === 'rscode.simCamera' }));
	await Bun.sleep(10);
	expect(JSON.parse(fs.readFileSync(control, 'utf8'))).toMatchObject({ fps: 15, video, paused: true });

	await state.commands.get('rscode.simCamera.stop')!();
	expect(state.status.visible).toBe(false);
	expect(fs.existsSync(control)).toBe(false);
});

test('Run on a device destination is refused with a message and launches nothing', async () => {
	activate(fakeXcode({ destination: { id: '00008110-000A', type: 'iOSDevice', name: 'iPhone' } }));
	await state.commands.get('rscode.simCamera.run')!();
	expect(state.messages).toEqual(['Simulator Camera: Simulator Camera runs an app on an iOS simulator only. Choose an iOS simulator as the destination.']);
	expect(api.launches).toHaveLength(0);
	expect(state.status.visible).toBe(false);
});

test('Debug with Simulator Camera starts the Xcode debug configuration with the library in the launch environment only while it starts', async () => {
	activate();
	let seen: Record<string, string | undefined> = {};
	state.startDebugging = async () => {
		seen = { ...process.env };
		state.startListeners.forEach(listener => listener({ id: 's1', type: 'lldb-dap' }));
		return true;
	};
	await state.commands.get('rscode.simCamera.debug')!();
	expect(state.messages).toEqual([]);
	expect(state.started).toEqual([{ type: 'rscode-xcode', request: 'launch', name: 'Xcode: Run and Debug' }]);
	expect(seen.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES).toMatch(/RSSimulatorCamera\.dylib$/);
	expect(seen.SIMCTL_CHILD_RS_SIMCAM_VIDEO).toBe(video);
	expect(process.env.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES).toBeUndefined();
	expect(process.env.SIMCTL_CHILD_RS_SIMCAM_VIDEO).toBeUndefined();
	expect(state.status).toMatchObject({ visible: true, text: '$(device-camera-video) face.mov' });
	const control = seen.SIMCTL_CHILD_RS_SIMCAM_CONTROL!;
	expect(fs.existsSync(control)).toBe(true);
	state.endListeners.forEach(listener => listener({ id: 's1' }));
	await Bun.sleep(10);
	expect(state.status.visible).toBe(false);
	expect(fs.existsSync(control)).toBe(false);
});

test('Debug is refused for a device, with the Main Thread Checker, or when it did not start', async () => {
	activate(fakeXcode({ destination: { id: '00008110-000A', type: 'iOSDevice', name: 'iPhone' } }));
	await state.commands.get('rscode.simCamera.debug')!();
	expect(state.messages.pop()).toContain('iOS simulator only');
	expect(state.started).toHaveLength(0);

	for (const subscription of context.subscriptions) subscription.dispose();
	activate();
	state.config['rscode.xcode.diagnostics.mainThreadChecker'] = true;
	await state.commands.get('rscode.simCamera.debug')!();
	expect(state.messages.pop()).toContain('Main Thread Checker');
	expect(state.started).toHaveLength(0);

	state.config['rscode.xcode.diagnostics.mainThreadChecker'] = false;
	let control = '';
	state.startDebugging = async () => ((control = process.env.SIMCTL_CHILD_RS_SIMCAM_CONTROL!), false);
	await state.commands.get('rscode.simCamera.debug')!();
	expect(state.messages).toEqual([]);
	expect(state.status.visible).toBe(false);
	expect(process.env.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES).toBeUndefined();
	expect(control).toMatch(/control\.json$/);
	expect(fs.existsSync(control)).toBe(false);
});

test('Run without a video asks for one and builds nothing', async () => {
	activate();
	state.config['rscode.simCamera.video'] = '';
	await state.commands.get('rscode.simCamera.run')!();
	expect(state.messages).toEqual(['Simulator Camera: Choose a video for the simulator camera (rscode.simCamera.video).']);
	expect(api.calls).toHaveLength(0);
});
