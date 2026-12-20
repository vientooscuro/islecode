import { afterEach, beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fakeXcode } from './fake-xcode';
const { CameraRun } = require('../lib/camera-run');

let dir: string;
let video: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simcam-run-'));
	video = path.join(dir, 'face.mov');
	fs.writeFileSync(video, '');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const camera = (api: any, settings = {}) => new CameraRun({ api, kitDir: path.join(import.meta.dir, '..', 'kit'), storageDir: path.join(dir, 'store'), settings: { video, loop: true, fps: 0, mirror: false, rotation: 0, ...settings } });

test('Run builds the library and has rscode.xcode launch the selected app with its variables and the control file', async () => {
	const api = fakeXcode();
	const run = camera(api, { fps: 24, mirror: true });
	await run.start();
	expect(run.phase).toBe('running');
	expect(run.bundleId).toBe('com.example.app');
	expect(api.calls.map(call => call[0] === 'capture' ? call[2] : call[0]).at(-1)).toBe('launchSimulatorApp');
	const [{ environment, control, selection }] = api.launches;
	expect(selection.scheme).toBe('App');
	expect(environment.DYLD_INSERT_LIBRARIES).toMatch(/\/store\/kit\/[0-9a-f]{16}\/RSSimulatorCamera\.dylib$/);
	expect(environment).toMatchObject({ RS_SIMCAM_VIDEO: video, RS_SIMCAM_FPS: '24', RS_SIMCAM_MIRROR: '1', RS_SIMCAM_LOOP: '1', RS_SIMCAM_ROTATION: '0' });
	expect(Object.keys(environment).every(name => !name.startsWith('SIMCTL_CHILD_'))).toBe(true);
	expect(control).toEqual({ video, loop: true, fps: 24, mirror: true, rotation: 0, paused: false, restart: 0 });

	const other = path.join(dir, 'other.mp4');
	await run.update({ video: other, paused: true });
	await run.restartVideo();
	expect(JSON.parse(fs.readFileSync(run.controlPath, 'utf8'))).toMatchObject({ video: other, paused: true, restart: 1 });

	const controlDir = run.controlDir;
	const ended = new Promise(resolve => run.once('ended', resolve));
	await run.stop();
	expect(await ended).toEqual({ aborted: true });
	expect(fs.existsSync(controlDir)).toBe(false);
});

test('the app ending by itself, or Xcode: Stop, ends the run and removes the control file', async () => {
	const api = fakeXcode();
	const run = camera(api);
	await run.start();
	const controlDir = run.controlDir;
	const ended = new Promise(resolve => run.once('ended', resolve));
	api.exit(0);
	expect(await ended).toEqual({ code: 0 });
	expect(run.phase).toBe('ended');
	expect(fs.existsSync(controlDir)).toBe(false);
});

test('a device destination, a missing video or a refused launch ends the run with its reason and no control file', async () => {
	const device = fakeXcode({ destination: { id: '00008110-000A', type: 'iOSDevice', name: 'iPhone' } });
	await expect(camera(device).start()).rejects.toThrow('iOS simulator only');
	expect(device.launches).toHaveLength(0);
	const refused = fakeXcode({ failure: 'This launch inserts a library (DYLD_INSERT_LIBRARIES) and so do the scheme diagnostics' });
	const run = camera(refused);
	await expect(run.start()).rejects.toThrow('so do the scheme diagnostics');
	expect(run.phase).toBe('ended');
	expect(fs.existsSync(path.dirname(run.controlPath))).toBe(false);
	const api = fakeXcode();
	await expect(camera(api, { video: path.join(dir, 'missing.mov') }).start()).rejects.toThrow('does not exist');
	expect(api.calls).toHaveLength(0);
});
