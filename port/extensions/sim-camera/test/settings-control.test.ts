import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const settings = require('../lib/settings');
const control = require('../lib/control');
const manifest = require('../package.json');

test('the video setting resolves home, workspace-relative and ${workspaceFolder} paths', () => {
	expect(settings.resolveVideo('/v/face.mov', '/work')).toBe('/v/face.mov');
	expect(settings.resolveVideo('videos/face.mov', '/work')).toBe('/work/videos/face.mov');
	expect(settings.resolveVideo('${workspaceFolder}/videos/../face.mov', '/work')).toBe('/work/face.mov');
	expect(settings.resolveVideo('~/face.mov', '/work')).toBe(path.join(os.homedir(), 'face.mov'));
	expect(settings.resolveVideo('face.mov', undefined)).toBe('');
	expect(settings.resolveVideo('  ', '/work')).toBe('');
	expect(settings.resolveVideo(42, '/work')).toBe('');
});

test('the settings are read with their defaults and clamped', () => {
	const values: Record<string, unknown> = {};
	const get = (name: string) => values[name];
	expect(settings.read(get, '/work')).toEqual({ video: '', loop: true, fps: 0, mirror: false, rotation: 0 });
	Object.assign(values, { video: 'a.mp4', loop: false, fps: 1000, mirror: true, rotation: 270 });
	expect(settings.read(get, '/work')).toEqual({ video: '/work/a.mp4', loop: false, fps: 240, mirror: true, rotation: 270 });
	Object.assign(values, { fps: -3, rotation: 45 });
	expect(settings.read(get, '/work')).toMatchObject({ fps: 0, rotation: 0 });
	const properties = manifest.contributes.configuration.properties;
	expect(Object.keys(properties).sort()).toEqual(['rscode.simCamera.fps', 'rscode.simCamera.loop', 'rscode.simCamera.mirror', 'rscode.simCamera.rotation', 'rscode.simCamera.video']);
	expect(properties['rscode.simCamera.rotation'].enum).toEqual(settings.ROTATIONS);
});

test('a missing, unknown or absent video is named before a build', () => {
	expect(settings.videoProblem('', () => true)).toContain('rscode.simCamera.video');
	expect(settings.videoProblem('/v/face.gif', () => true)).toContain('not a .mov, .mp4 or .m4v');
	expect(settings.videoProblem('/v/face.MOV', () => false)).toContain('does not exist');
	expect(settings.videoProblem('/v/face.MOV', () => true)).toBeUndefined();
});

test('the control file is one JSON object of known keys with checked types', () => {
	expect(JSON.parse(control.serialize({ video: '/v/a.mov', loop: false, fps: 15, mirror: true, rotation: 90, paused: true, restart: 2, other: 'x' }))).toEqual({ video: '/v/a.mov', loop: false, fps: 15, mirror: true, rotation: 90, paused: true, restart: 2 });
	expect(JSON.parse(control.serialize({ paused: false }))).toEqual({ paused: false });
	expect(() => control.serialize({ loop: 'yes' })).toThrow('loop must be a boolean');
	expect(() => control.serialize({ fps: Number.NaN })).toThrow('fps must be a number');
	expect(() => control.serialize({ video: 3 })).toThrow('video must be a path');
});

test('the control file is replaced whole and is private', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simcam-control-'));
	const file = path.join(dir, 'control.json');
	await control.write(file, { video: '/v/a.mov', paused: false });
	await control.write(file, { video: '/v/b.mov', paused: true });
	expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ video: '/v/b.mov', paused: true });
	expect(fs.statSync(file).mode & 0o777).toBe(0o600);
	expect(fs.readdirSync(dir)).toEqual(['control.json']);
	fs.rmSync(dir, { recursive: true });
});

test('the library reads every key the control file writes', () => {
	const engine = fs.readFileSync(path.join(import.meta.dir, '..', 'kit', 'Engine.m'), 'utf8');
	const read = [...engine.matchAll(/control\[@"([a-z]+)"\]/g)].map(match => match[1]);
	expect([...new Set(read)].sort()).toEqual([...control.KEYS].sort());
});
