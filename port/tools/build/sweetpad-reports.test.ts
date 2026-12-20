import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
const observe = require('./sweetpad-reports.js');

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
	const monitor = observe({ extensions: { getExtension: () => ({ activate }) }, workspace: { isTrusted: true } }, manager);
	await Promise.resolve();
	const start = (command: string, scheme: string) => manager.emit('buildSessionStarted', { command, scheme, configuration: 'Debug' });
	const end = (scheme: string, status: string) => manager.emit('buildSessionEnded', { scheme, status });
	const line = (line: string, diagnostic?: any) => manager.emit('buildLogLine', { line, diagnostic });
	line('not building');
	start('launch', 'Trail');
	line('Compiling');
	start('test', 'Maps');
	line('ambiguous');
	records[0].meta.cancel();
	end('Trail', 'cancelled');
	records[1].meta.cancel();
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
