import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
const observe = require('./sweetpad-reports.js');
const execution = (scheme: string) => ({ task: { definition: { lockId: 'sweetpad.build', metadata: { scheme } } } });

test('only SweetPad build lines reach their own task, including a real terminal status', async () => {
	const records: any[] = [];
	const stopped: string[] = [];
	const manager = Object.assign(new EventEmitter(), { isSchemeRunning: () => true, stopScheme: (name: string) => stopped.push(name) });
	const activate = async () => ({
		beginSweetPadBuild(meta: any) {
			const events: any[] = [];
			records.push({ meta, events });
			return { line: (value: string) => events.push(value), diagnostic: (value: any) => events.push(value), finish: (value: any) => events.push(value) };
		},
	});
	const tasks = { taskExecutions: [] as ReturnType<typeof execution>[] };
	const monitor = observe({ extensions: { getExtension: () => ({ activate }) }, workspace: { isTrusted: true }, tasks }, manager);
	await Promise.resolve();
	const start = (command: string, scheme: string) => manager.emit('buildSessionStarted', { command, scheme, configuration: 'Debug' });
	const end = (scheme: string, status: string) => manager.emit('buildSessionEnded', { scheme, status });
	const line = (line: string, diagnostic?: any) => manager.emit('buildLogLine', { line, diagnostic });
	line('not building');
	start('launch', 'Trail');
	line('Compiling');
	start('test', 'Maps');
	tasks.taskExecutions.push(execution('Maps'));
	line('ambiguous');
	expect(records[0].meta.cancel()).toBe(false);
	expect(records[1].meta.cancel()).toBe(false);
	end('Trail', 'cancelled');
	await records[1].meta.cancel();
	const diagnostic = { file: '/w/Point.swift', line: 1, severity: 'error', message: 'Missing Point' };
	line('Failed', diagnostic);
	end('Maps', 'failed');
	start('run', 'Trail');
	line('application output');
	end('Trail', 'succeeded');
	start('resolve-deps', 'Workspace');
	end('Workspace', 'succeeded');
	start('build', 'Trail');
	monitor.dispose();
	line('after disposal');
	expect(stopped).toEqual(['Maps']);
	expect(records.map(({ meta, events }) => [meta.action, events])).toEqual([
		['run', ['Compiling', { code: null, aborted: true }]],
		['test', ['Failed', diagnostic, { code: 1, aborted: false }]],
		['resolve', [{ code: 0, aborted: false }]],
		['build', [{ code: null, aborted: true }]],
	]);
	expect(manager.listenerCount('buildLogLine')).toBe(0);
});

test('only the matching SweetPad build gets its counters with the original command and formatting pipeline', async () => {
	const execute = require('./sweetpad-progress.js');
	const manager = new EventEmitter();
	const traces: string[] = [];
	const activate = async () => ({
		beginSweetPadBuild({ scheme }: any) {
			return {
				async withBuildProgress(file: string, read: any, run: any) {
					expect(file).toBe('xcodebuild');
					traces.push(scheme);
					expect(read('DEVELOPER_DIR')).toBe('/Applications/Tools.app/Contents/Developer');
					return run({ channel: scheme });
				},
				finish() {},
			};
		},
	});
	const workspace = { isTrusted: true };
	const observer = observe({ extensions: { getExtension: () => ({ activate }) }, workspace, tasks: { taskExecutions: [] } }, manager);
	await Promise.resolve();
	const start = (scheme: string) => manager.emit('buildSessionStarted', { command: 'launch', scheme });
	const original = { command: 'xcodebuild', args: ['-scheme', 'Signal', 'build'], env: { MODE: 'QA' }, pipes: [{ command: 'xcbeautify', args: [] }] };
	const run = () => execute(manager, {
		buildExecuteEnv: async () => ({ DEVELOPER_DIR: '/Applications/Tools.app/Contents/Developer', SHELL_ONLY: 'value' }),
		execute: (options: any) => options,
	}, original);
	start('Beacon');
	expect(await run()).toBe(original);
	start('Signal');
	expect(await run()).toEqual({ ...original, env: { MODE: 'QA', channel: 'Signal' } });
	expect(original.env).toEqual({ MODE: 'QA' });
	workspace.isTrusted = false;
	expect(await run()).toBe(original);
	workspace.isTrusted = true;
	start('Signal');
	expect(await run()).toBe(original);
	observer.dispose();
	expect(await run()).toBe(original);
	expect(traces).toEqual(['Signal']);
});

test('cancelling while preparing progress cannot start a late terminal even after a replacement', async () => {
	const execute = require('./sweetpad-progress.js');
	const manager = new EventEmitter();
	let calls = 0;
	const terminal = { execute() { calls++; } };
	const ready = Promise.withResolvers<void>();
	const activate = async () => ({
		beginSweetPadBuild: () => ({
			finish() {},
			async withBuildProgress(_file: string, _read: any, run: any) {
				await ready.promise;
				return run({});
			},
		}),
	});
	const monitor = observe({ extensions: { getExtension: () => ({ activate }) }, workspace: { isTrusted: true }, tasks: { taskExecutions: [] } }, manager);
	await Promise.resolve();
	const start = () => manager.emit('buildSessionStarted', { command: 'build', scheme: 'App' });
	const spec = { command: 'xcodebuild', args: ['-scheme', 'App', 'build'] };
	start();
	const cancelled = execute(manager, terminal, spec);
	manager.emit('buildSessionEnded', { scheme: 'App', status: 'cancelled' });
	start();
	const disposed = execute(manager, terminal, spec);
	monitor.dispose();
	ready.resolve();
	for (const result of await Promise.allSettled([cancelled, disposed])) {
		expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
	}
	expect(calls).toBe(0);
});

test('an early SweetPad build cancellation cannot stop a replacement of the same scheme', async () => {
	const stopped: string[] = [];
	const manager = Object.assign(new EventEmitter(), { isSchemeRunning: () => true, stopScheme: (name: string) => stopped.push(name) });
	const cancel: (() => unknown)[] = [];
	const activate = async () => ({ beginSweetPadBuild(meta: any) { cancel.push(meta.cancel); } });
	const tasks = { taskExecutions: [execution('App')] };
	const monitor = observe({ extensions: { getExtension: () => ({ activate }) }, workspace: { isTrusted: true }, tasks }, manager);
	await Promise.resolve();
	const start = () => manager.emit('buildSessionStarted', { command: 'build', scheme: 'App' });
	start();
	expect(cancel[0]()).toBe(false); // A previous execution is still draining.
	tasks.taskExecutions.length = 0;
	expect(cancel[0]()).toBe(false);
	start();
	manager.emit('buildSessionEnded', { scheme: 'App', status: 'cancelled' });
	tasks.taskExecutions.push(execution('App'), execution('App'));
	expect(cancel[1]()).toBe(false);
	tasks.taskExecutions.shift();
	expect(cancel[0]()).toBe(false);
	expect(stopped).toEqual([]);
	await cancel[1]();
	expect(stopped).toEqual(['App']);
	monitor.dispose();
});

test('a run gets the arguments its trace prepares, and a refusal starts nothing', async () => {
	const execute = require('./sweetpad-progress.js');
	const manager = new EventEmitter();
	let refuse = false;
	const activate = async () => ({
		beginSweetPadBuild: () => ({
			finish() {},
			buildArguments(args: string[], environment: any) {
				if (refuse) throw new Error('The key is incomplete');
				return { args: [...args, '-key'], env: { XCODE_XCCONFIG_FILE: environment.SOURCE } };
			},
		}),
	});
	const monitor = observe({ extensions: { getExtension: () => ({ activate }) }, workspace: { isTrusted: true }, tasks: { taskExecutions: [] } }, manager);
	await Promise.resolve();
	manager.emit('buildSessionStarted', { command: 'launch', scheme: 'App' });
	const started: any[] = [];
	const spec = { command: 'xcodebuild', args: ['-scheme', 'App', 'build'] };
	const run = () => execute(manager, { buildExecuteEnv: async () => ({ SOURCE: '/login.xcconfig' }), execute: (command: any) => started.push([command.args, command.env]) }, spec);
	await run();
	expect([started, spec.args]).toEqual([[[['-scheme', 'App', 'build', '-key'], { XCODE_XCCONFIG_FILE: '/login.xcconfig' }]], ['-scheme', 'App', 'build']]);
	refuse = true;
	await expect(run()).rejects.toThrow('incomplete');
	expect(started).toHaveLength(1);
	monitor.dispose();
});
