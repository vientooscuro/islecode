import { afterEach, beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fakeXcode, simulator } from './fake-xcode';
const { CameraRun } = require('../lib/camera-run');

let dir: string;
let video: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simcam-run-'));
	video = path.join(dir, 'face.mov');
	fs.writeFileSync(video, '');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function camera(api: any, settings = {}) {
	const lines: string[] = [];
	const run = new CameraRun({ api, kitDir: path.join(import.meta.dir, '..', 'kit'), storageDir: path.join(dir, 'store'), settings: { video, loop: true, fps: 0, mirror: false, rotation: 0, ...settings }, appendLine: (line: string) => lines.push(line) });
	return { run, lines };
}

test('Run builds, installs and launches the app on the simulator with the library and the camera settings', async () => {
	const api = fakeXcode();
	const { run, lines } = camera(api, { fps: 24, mirror: true });
	await run.start();
	expect(run.phase).toBe('running');
	expect(run.pid).toBe(4242);
	const steps = api.calls.map(call => call.slice(0, 3).join(' '));
	expect(steps.indexOf('stream xcodebuild -project')).toBeLessThan(steps.indexOf(`install ${simulator.id} /dd/Build/Products/Debug-iphonesimulator/App.app`));
	expect(api.calls.at(-1)).toEqual(['stream', 'xcrun', 'simctl', 'launch', '--console', '--terminate-running-process', simulator.id, 'com.example.app']);
	const [{ env, control }] = api.launches;
	expect(env.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES).toMatch(/\/store\/kit\/[0-9a-f]{16}\/RSSimulatorCamera\.dylib$/);
	expect(env.SIMCTL_CHILD_RS_SIMCAM_VIDEO).toBe(video);
	expect(env.SIMCTL_CHILD_RS_SIMCAM_FPS).toBe('24');
	expect(env.SIMCTL_CHILD_RS_SIMCAM_MIRROR).toBe('1');
	expect(control).toEqual({ video, loop: true, fps: 24, mirror: true, rotation: 0, paused: false, restart: 0 });
	expect(lines).toEqual(['FIXTURE second=1 frames=30', '[SimulatorCamera] Playing face.mov']);
	expect(process.env.SIMCTL_CHILD_DYLD_INSERT_LIBRARIES).toBeUndefined();

	const other = path.join(dir, 'other.mp4');
	await run.update({ video: other, paused: true });
	await run.restartVideo();
	expect(JSON.parse(fs.readFileSync(run.controlPath, 'utf8'))).toMatchObject({ video: other, paused: true, restart: 1 });

	const controlDir = run.controlDir;
	const ended = new Promise(resolve => run.once('ended', resolve));
	await run.stop();
	await ended;
	expect(api.calls.some(call => call.join(' ') === `capture xcrun simctl terminate ${simulator.id} com.example.app`)).toBe(true);
	expect(fs.existsSync(controlDir)).toBe(false);
	expect(api.released).toBe(true);
});

test('the app ending by itself ends the run and removes the control file', async () => {
	const api = fakeXcode();
	const { run } = camera(api);
	await run.start();
	const controlDir = run.controlDir;
	const ended = new Promise(resolve => run.once('ended', resolve));
	api.exit(0);
	expect(await ended).toEqual({ code: 0 });
	expect(run.phase).toBe('ended');
	expect(fs.existsSync(controlDir)).toBe(false);
});

test('a device destination, a device build or a missing video is refused, and nothing is launched', async () => {
	for (const [api, message] of [
		[fakeXcode({ destination: { id: '00008110-000A', type: 'iOSDevice', name: 'iPhone' } }), 'iOS simulator only'],
		[fakeXcode({ platform: 'iphoneos' }), 'iOS simulator only'],
		[fakeXcode({ debugging: true }), 'A debug session is using this simulator'],
		[fakeXcode({ buildCode: 65 }), 'The build failed: cannot find type'],
	] as const) {
		const { run } = camera(api);
		await expect(run.start()).rejects.toThrow(message);
		expect(api.launches).toHaveLength(0);
		expect(run.phase).toBe('ended');
	}
	const api = fakeXcode();
	const { run } = camera(api, { video: path.join(dir, 'missing.mov') });
	await expect(run.start()).rejects.toThrow('does not exist');
	expect(api.calls).toHaveLength(0);
});
