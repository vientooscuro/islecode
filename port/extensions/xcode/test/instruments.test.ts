import { expect, test } from 'bun:test';
const i = require('../lib/instruments');

test('template list parsing keeps standard and user templates', () => {
	const text = '== Standard Templates ==\nActivity Monitor\nTime Profiler\n\n== User Templates ==\nImmediateLogging\n';
	expect(i.parseTemplates(text)).toEqual(['Activity Monitor', 'Time Profiler', 'ImmediateLogging']);
});

test('record arguments attach to the app on the device', () => {
	expect(i.recordArgs({ template: 'Time Profiler', device: 'U', process: 'Probe', output: '/t/a.trace' })).toEqual(['xctrace', 'record', '--template', 'Time Profiler', '--device', 'U', '--attach', 'Probe', '--output', '/t/a.trace', '--no-prompt']);
});

test('trace file name is safe', () => {
	expect(i.traceName('Time Profiler', 'My/App', new Date('2026-01-02T03:04:05Z'))).toBe('My_App-Time_Profiler-20260102-030405.trace');
});

test('templates keep their group, so a user template named like a standard one is told apart', () => {
	const text = '== Standard Templates ==\nLogging\nTime Profiler\n\n== User Templates ==\nLogging\nMine\n';
	expect(i.groupTemplates(text)).toEqual([
		{ group: 'Standard Templates', names: ['Logging', 'Time Profiler'] },
		{ group: 'User Templates', names: ['Logging', 'Mine'] },
	]);
	expect(i.groupTemplates('')).toEqual([]);
});
