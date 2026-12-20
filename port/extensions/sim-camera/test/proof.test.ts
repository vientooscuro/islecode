// The real proof, opt in: RSCODE_SIM_CAMERA_PROOF=1 bun test port/extensions/sim-camera/test/proof.test.ts
// Builds the library with this Mac's Xcode, makes two synthetic videos, creates its own simulator, and runs the fixture
// app (test/fixtures/SimCameraFixture, which knows nothing of the camera library) through rscode.xcode's own
// launchSimulatorApp (port/extensions/xcode/run.js) with the library's variables: it builds, installs and launches the
// app on the simulator, and the app's lines arrive through observeAppOutput. Everything it makes goes into one
// temporary folder, the simulator it created and the fixture's DerivedData folder, all removed at the end.
import { afterAll, expect, mock, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const { ensureKit } = require('../lib/kit-build');
const launch = require('../lib/launch');

const enabled = process.env.RSCODE_SIM_CAMERA_PROOF === '1';
const fixtures = path.join(import.meta.dir, 'fixtures');
const project = path.join(fixtures, 'SimCameraFixture');
const work = enabled ? fs.mkdtempSync(path.join(os.tmpdir(), 'rscode-simcam-proof-')) : '';
let udid = '';
let xcode: any;
let ownsDerivedData = false;
if (enabled) {
	const { vscode, state } = require('../../xcode/test/vscode-mock');
	state.folders = [project];
	mock.module('vscode', () => vscode);
	const env = {
		root: project, container: { kind: 'project', path: path.join(project, 'SimCameraFixture.xcodeproj') },
		running: new Set(), output: { appendLine() {}, show() {} }, context: { subscriptions: [], workspaceState: { get() {} } },
	};
	xcode = require('../../xcode/api').create(env);
}

function run(file: string, args: string[], options: any = {}) {
	const result = spawnSync(file, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
	return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function must(file: string, args: string[], options: any = {}) {
	const result = run(file, args, options);
	if (result.code !== 0) throw new Error(`${file} ${args.join(' ')} failed: ${result.stderr.slice(-2000)}`);
	return result.stdout;
}

// Run builds into Xcode's default DerivedData; the fixture's folder there is named after it.
function derivedData() {
	const root = path.join(os.homedir(), 'Library', 'Developer', 'Xcode', 'DerivedData');
	return fs.existsSync(root) ? fs.readdirSync(root).filter(name => /^SimCameraFixture-[a-z]+$/.test(name)).map(name => path.join(root, name)) : [];
}

afterAll(() => {
	if (!enabled) return;
	if (udid) {
		run('xcrun', ['simctl', 'shutdown', udid]);
		run('xcrun', ['simctl', 'delete', udid]);
	}
	if (ownsDerivedData) for (const dir of derivedData()) fs.rmSync(dir, { recursive: true, force: true });
	fs.rmSync(work, { recursive: true, force: true });
});

/** Runs the fixture with the library through rscode.xcode; `during(line)` sees each line. Resolves the app's lines. */
async function runFixture(dylib: string, settings: any, fixture: Record<string, string>, during?: (line: string) => void): Promise<string[]> {
	const controlPath = path.join(work, 'control.json');
	fs.writeFileSync(controlPath, JSON.stringify({ video: settings.video }));
	const lines: string[] = [];
	const subscription = xcode.observeAppOutput((line: any) => {
		lines.push(line.text);
		console.log(`    ${line.text}`);
		during?.(line.text);
	});
	const launched: any[] = [];
	try {
		const selection = { scheme: 'SimCameraFixture', configuration: 'Debug', destination: { type: 'iOSSimulator', id: udid, name: 'proof simulator' } };
		const result = await xcode.launchSimulatorApp({ selection, environment: { ...launch.cameraEnvironment({ dylib, settings, controlPath }), ...fixture }, signal: AbortSignal.timeout(300_000), onLaunch: (item: any) => launched.push(item) });
		expect(result).toEqual({ code: 0 });
		expect(launched).toEqual([{ udid, bundleId: 'dev.rscode.simcamera.fixture' }]);
	} finally {
		subscription.dispose();
	}
	return lines;
}

const field = (line: string, name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(line)?.[1];
// A second with fewer than 15 frames (startup) has no sample: it counts frames only.
const seconds = (lines: string[]) => lines.filter(line => line.startsWith('FIXTURE second=') && line.includes(' size=')).map(line => ({ second: Number(field(line, 'second')), frames: Number(field(line, 'frames')), size: field(line, 'size'), format: field(line, 'format'), rgb: field(line, 'rgb'), luma: Number(field(line, 'luma')), bright: field(line, 'bright'), delta: Number(field(line, 'ptsDeltaMs')) }));
const line = (lines: string[], prefix: string) => lines.find(item => item.startsWith(prefix)) ?? '';
const colorOf = (rgb = '') => {
	const [r, g, b] = rgb.split(',').map(Number);
	if (Math.abs(r - g) < 20 && Math.abs(g - b) < 20) return 'gray';
	if (r > 200 && g > 200) return 'yellow';
	return r > 200 ? 'red' : g > 200 ? 'green' : b > 200 ? 'blue' : rgb;
};

test.skipIf(!enabled)('an unchanged camera app on the simulator receives the video at its rate, size, format, orientation and mirroring', async () => {
	const free = Number(must('df', ['-g', os.homedir()]).trim().split('\n').at(-1)!.split(/\s+/)[3]);
	expect(free).toBeGreaterThanOrEqual(6);
	const dylib = await ensureKit({ kitDir: path.join(import.meta.dir, '..', 'kit'), storageDir: path.join(work, 'store'), run: async (file: string, args: string[]) => run(file, args) });
	expect(must('lipo', ['-archs', dylib]).trim().split(' ').sort()).toEqual(['arm64', 'x86_64']);
	for (const [name, colors] of [['rgb.mp4', 'red,green,blue'], ['gray.mp4', 'gray,yellow']]) {
		must('xcrun', ['swift', path.join(fixtures, 'make-video.swift'), path.join(work, name), '360', '640', '30', colors], { cwd: work });
	}
	const sdkVersion = must('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-version']).trim();
	const runtimes = JSON.parse(must('xcrun', ['simctl', 'list', 'runtimes', 'available', '-j'])).runtimes.filter((item: any) => item.platform === 'iOS');
	const runtime = runtimes.filter((item: any) => item.version === sdkVersion).sort((a: any, b: any) => a.identifier.length - b.identifier.length)[0] ?? runtimes.at(-1);
	const deviceType = runtime.supportedDeviceTypes.find((item: any) => item.productFamily === 'iPhone');
	udid = must('xcrun', ['simctl', 'create', 'rscode-simcam-proof', deviceType.identifier, runtime.identifier]).trim();
	must('xcrun', ['simctl', 'boot', udid]);
	must('xcrun', ['simctl', 'bootstatus', udid, '-b']);
	// A SimCameraFixture folder already in DerivedData is someone else's: the proof leaves it and stops.
	expect(derivedData()).toEqual([]);
	ownsDerivedData = true;
	const settings = { video: path.join(work, 'rgb.mp4'), loop: true, fps: 0, mirror: false, rotation: 0 };

	// Back camera, BGRA, portrait: upright frames at 30 fps, one color a second, a photo and the preview.
	const portrait = await runFixture(dylib, settings, { FIXTURE_SECONDS: '6' });
	expect(line(portrait, 'FIXTURE authorization=')).toBe('FIXTURE authorization=3 discovery=Back Camera,Front Camera');
	expect(line(portrait, 'FIXTURE movieOutputAllowed=')).toBe('FIXTURE movieOutputAllowed=false');
	// The first seconds of a fresh simulator can stall on a busy Mac; the rate is judged once it has settled.
	const steady = seconds(portrait).filter(item => item.second >= 3 && item.second <= 6);
	expect(steady.length).toBeGreaterThanOrEqual(3);
	for (const item of seconds(portrait)) expect(item).toMatchObject({ size: '360x640', format: 'BGRA', bright: 'top-start' });
	// The rate is the average of the settled seconds: one second can lose frames to a stall of the Mac itself.
	const rate = steady.reduce((sum, item) => sum + item.frames, 0) / steady.length;
	expect(rate).toBeGreaterThanOrEqual(26);
	expect(rate).toBeLessThanOrEqual(31);
	expect(steady.filter(item => Math.abs(item.delta - 33.3) < 2).length).toBeGreaterThanOrEqual(2);
	// The sample is frame 15 of each second, so second N shows the color of video second (N - 1) % 3.
	expect(steady.map(item => colorOf(item.rgb))).toEqual(steady.map(item => ['red', 'green', 'blue'][(item.second - 1) % 3]));
	expect(line(portrait, 'FIXTURE photo')).toMatch(/^FIXTURE photo bytes=[1-9]\d+ size=360x640 settings=360x640$/);
	expect(line(portrait, 'FIXTURE preview')).toBe('FIXTURE preview frames=true image=360x640 previewMirrored=false');

	// 420v at the sensor's own angle: landscape buffers, the video turned a quarter counterclockwise as a phone's are.
	const landscape = await runFixture(dylib, settings, { FIXTURE_SECONDS: '3', FIXTURE_FORMAT: '420v', FIXTURE_ORIENTATION: 'landscapeRight' });
	for (const item of seconds(landscape).filter(item => item.second >= 2)) expect(item).toMatchObject({ size: '640x360', format: '420v', bright: 'left-end' });

	// Front camera, 420f, data output mirrored by the app; the preview mirrors on its own.
	const front = await runFixture(dylib, settings, { FIXTURE_SECONDS: '3', FIXTURE_FORMAT: '420f', FIXTURE_POSITION: 'front', FIXTURE_MIRROR: '1' });
	expect(line(front, 'FIXTURE device=')).toStartWith('FIXTURE device=Front Camera position=2');
	for (const item of seconds(front).filter(item => item.second >= 2)) expect(item).toMatchObject({ size: '360x640', format: '420f', bright: 'top-end' });
	expect(line(front, 'FIXTURE preview')).toEndWith('previewMirrored=true');

	// The control file switches the video and the rate while the app runs.
	let switched = false;
	const live = await runFixture(dylib, settings, { FIXTURE_SECONDS: '7' }, item => {
		if (!switched && item.startsWith('FIXTURE second=2 ')) {
			switched = true;
			fs.writeFileSync(path.join(work, 'control.json.tmp'), JSON.stringify({ video: path.join(work, 'gray.mp4'), fps: 15 }));
			fs.renameSync(path.join(work, 'control.json.tmp'), path.join(work, 'control.json'));
		}
	});
	expect(live.some(item => item.includes('Playing gray.mp4'))).toBe(true);
	const after = seconds(live).filter(item => item.second >= 5);
	expect(after.length).toBeGreaterThanOrEqual(2);
	for (const item of after) {
		expect(['gray', 'yellow']).toContain(colorOf(item.rgb));
		expect(item.frames).toBeGreaterThanOrEqual(12);
		expect(item.frames).toBeLessThanOrEqual(16);
	}
}, 900_000);
