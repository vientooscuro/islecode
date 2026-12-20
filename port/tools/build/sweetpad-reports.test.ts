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
