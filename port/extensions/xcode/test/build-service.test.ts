import { expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { withProgress } = require('../lib/build-service');

test('build service leaves custom tools and existing service choices alone', async () => {
	for (const [file, env] of [
		['/custom/build', {}],
		['/usr/bin/xcodebuild', { SWBBUILDSERVICE_PATH: 'custom' }],
		['/usr/bin/xcodebuild', { XCBBUILDSERVICE_BUNDLE_PATH: 'custom' }],
		['/usr/bin/xcodebuild', { SWIFTBUILD_LAUNCH_IN_PROCESS: '1' }],
	] as const) {
		const options = { env, onBuildProgress() {} };
		expect(await withProgress(file, options, (opts: any) => opts)).toBe(options);
	}
});

function frame(body: Buffer) {
	const header = Buffer.alloc(12);
	header.writeUInt32LE(body.length, 8);
	return Buffer.concat([header, body]);
}

function update(status: string, percent: number) {
	const string = (s: string) => Buffer.concat([Buffer.from([0xd9, Buffer.byteLength(s)]), Buffer.from(s)]);
	const end = Buffer.alloc(10);
	end[0] = 0xcb;
	end.writeDoubleBE(percent, 1);
	end[9] = 0xc2;
	return frame(Buffer.concat([Buffer.from('\xb6BUILD_PROGRESS_UPDATED\x94', 'latin1'), string('Local Target'), string(status), end]));
}

test.skipIf(process.platform !== 'darwin')('build service forwards all bytes, isolates diagnostics and reports only measured progress', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'build-service-'));
	try {
		const helper = join(dir, 'progress');
		const compile = spawnSync('/usr/bin/clang', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2',
			join(import.meta.dir, '../progress/build-progress.c'), '-o', helper], { encoding: 'utf8' });
		expect(compile.stderr).toBe('');
		expect(compile.status).toBe(0);
		const app = join(dir, 'Demo Tools.app/Contents');
		const developer = join(app, 'Developer');
		const bin = join(app, 'SharedFrameworks/SwiftBuild.framework/PlugIns/SWBBuildService.bundle/Contents/MacOS');
		mkdirSync(bin, { recursive: true });
		mkdirSync(developer);
		writeFileSync(join(bin, 'SWBBuildService'), '#!/bin/sh\n[ -z "$SWBBUILDSERVICE_PATH$ISLECODE_SWB_SERVICE$ISLECODE_SWB_PROGRESS" ] || exit 8\nprintf "warning: before\\n" >&2\n/bin/cat\nexit 27\n', { mode: 0o755 });
		const input = Buffer.concat([
			frame(Buffer.alloc(0)), frame(Buffer.alloc(130983)), update('1\u2009/\u20092182', 0.25),
			update('Building 11 of 25 tasks', 37.5), update('Planning deferred tasks', -1),
			update('Scanning build tasks', 7.25), update('private output', Number.NaN),
			update('8 / 0', -1), update('90 / 12', 120),
			frame(Buffer.from('\xb6BUILD_PROGRESS_UPDATED\x94\xd9\xff', 'latin1')),
			Buffer.from([1, 2, 3]),
		]);
		const records: unknown[] = [], diagnostics: string[] = [];
		const options = { env: { DEVELOPER_DIR: developer }, onBuildProgress: (value: unknown) => records.push(value),
			onStderr: (line: string) => diagnostics.push(line) };
		const command = join(developer, 'usr/bin/xcodebuild');
		let socketPath = '';
		const status = await withProgress(command, options, async (wrapped: any) => {
			socketPath = wrapped.env.ISLECODE_SWB_PROGRESS;
			expect(existsSync(socketPath)).toBe(true);
			const child = spawn(wrapped.env.SWBBUILDSERVICE_PATH, [], { env: wrapped.env });
			const bytes: Buffer[] = [];
			child.stdout.on('data', data => bytes.push(data));
			child.stderr.on('data', data => wrapped.onStderr(data.toString().trimEnd()));
			const exit = new Promise(resolve => child.on('close', resolve));
			child.stdin.end(input);
			const code = await exit;
			expect(Buffer.concat(bytes).equals(input)).toBe(true);
			return code;
		}, helper);
		expect(existsSync(socketPath)).toBe(false);
		expect(status).toBe(27);
		expect(options.env).toEqual({ DEVELOPER_DIR: developer });
		expect(diagnostics).toEqual(['warning: before']);
		expect(records).toEqual([{ completed: 1, total: 2182, percent: 0.25 }, { completed: 11, total: 25, percent: 37.5 }, { percent: 7.25 }]);
		// SweetPad can find a different Xcode or an existing service in its login shell.
		const tools = join(developer, 'usr/bin');
		mkdirSync(tools, { recursive: true });
		writeFileSync(command, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
		const shell: Record<string, string> = { PATH: tools + ':relative-bin' };
		const selected = { env: {}, readEnvironment: (name: string) => shell[name], onBuildProgress() {} };
		const service = await withProgress('xcodebuild', selected, (ready: any) => ready.env.ISLECODE_SWB_SERVICE, helper);
		expect(service).toBe(join(bin, 'SWBBuildService'));
		shell.PATH = 'relative-bin:' + tools;
		expect(await withProgress('xcodebuild', selected, (opts: any) => opts, helper)).toBe(selected);
		shell.PATH = tools;
		shell.SWBBUILDSERVICE_PATH = '/other';
		expect(await withProgress('xcodebuild', selected, (opts: any) => opts, helper)).toBe(selected);
		rmSync(join(bin, 'SWBBuildService'));
		mkdirSync(join(bin, 'SWBBuildService'));
		expect(await withProgress(command, options, (opts: any) => opts, helper)).toBe(options);
		rmSync(bin, { recursive: true });
		expect(await withProgress(command, options, (opts: any) => opts, helper)).toBe(options);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
