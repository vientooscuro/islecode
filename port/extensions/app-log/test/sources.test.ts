import { expect, test } from 'bun:test';

const sources = require('../lib/sources');
const output = (category: string | undefined, text: string, extra = {}) => ({ type: 'event', event: 'output', body: { category, output: text, ...extra } });

test('the tracker takes stdout, stderr and console output and leaves telemetry, important, other events and requests', () => {
	expect(sources.dapOutput(output('stdout', 'a\n'))).toEqual({ stream: 'stdout', text: 'a\n' });
	expect(sources.dapOutput(output('stderr', 'b'))).toEqual({ stream: 'stderr', text: 'b' });
	expect(sources.dapOutput(output('console', 'c'))).toEqual({ stream: 'console', text: 'c' });
	expect(sources.dapOutput(output(undefined, 'd'))).toEqual({ stream: 'console', text: 'd' });
	for (const message of [
		output('telemetry', '{}'), output('important', 'x'), output('stdout', 'end', { group: 'end' }),
		{ type: 'event', event: 'stopped', body: { reason: 'breakpoint' } },
		{ type: 'request', command: 'evaluate', arguments: { expression: 'x' } },
		{ type: 'event', event: 'output', body: { category: 'stdout', output: 1 } }, undefined, null,
	]) {
		expect(sources.dapOutput(message)).toBeUndefined();
	}
});

test('the tracker joins output split over events into lines, per stream, and flushes the rest when the session stops', () => {
	const lines: [string, string][] = [];
	const tracker = sources.createTracker((stream: string, text: string) => lines.push([stream, text]));
	tracker.onDidSendMessage(output('stdout', '[Analytics] fir'));
	tracker.onDidSendMessage(output('stderr', 'warn\r\n'));
	tracker.onDidSendMessage(output('stdout', 'st\nsecond\n\nthird'));
	tracker.onDidSendMessage(output('telemetry', 'skipped\n'));
	expect(lines).toEqual([['stderr', 'warn'], ['stdout', '[Analytics] first'], ['stdout', 'second'], ['stdout', '']]);
	tracker.onExit();
	expect(lines.at(-1)).toEqual(['stdout', 'third']);
	tracker.onWillStopSession();
	expect(lines).toHaveLength(5);
});

test('a line longer than the limit is passed on without waiting for its end', () => {
	const lines: string[] = [];
	const joiner = new sources.LineJoiner((_: string, text: string) => lines.push(text), 8);
	joiner.push('stdout', '0123456789');
	joiner.push('stdout', 'ab\n');
	expect(lines).toEqual(['0123456789', 'ab']);
});

test('log stream NDJSON entries become lines, errors and faults on stderr; the header and broken lines are skipped', () => {
	const entry = (messageType: string, eventMessage: unknown) => JSON.stringify({ timestamp: '2026-01-01 10:00:00.000000+0000', messageType, eventMessage, subsystem: 'dev.example', processID: 42 });
	expect(sources.parseStreamLine(entry('Default', '[Analytics] tap'))).toEqual({ stream: 'stdout', text: '[Analytics] tap' });
	expect(sources.parseStreamLine(entry('Debug', 'multi\nline'))).toEqual({ stream: 'stdout', text: 'multi\nline' });
	expect(sources.parseStreamLine(entry('Error', 'bad'))).toEqual({ stream: 'stderr', text: 'bad' });
	expect(sources.parseStreamLine(entry('Fault', 'worse'))).toEqual({ stream: 'stderr', text: 'worse' });
	expect(sources.parseStreamLine('Filtering the log data using "process == \\"Probe\\""')).toBeUndefined();
	expect(sources.parseStreamLine('{not json')).toBeUndefined();
	expect(sources.parseStreamLine(entry('Default', 3))).toBeUndefined();
});

test('the log stream arguments quote one process name and refuse a name that could leave the quotes', () => {
	expect(sources.logStreamArgs('UDID', 'My App')).toEqual(['simctl', 'spawn', 'UDID', 'log', 'stream', '--style', 'ndjson', '--level', 'debug', '--predicate', 'process == "My App"']);
	for (const name of ['a"b', 'a\\b', 'a\nb', '', ' padded', 42]) {
		expect(() => sources.logStreamArgs('UDID', name)).toThrow();
	}
});

test('the booted simulators and their apps are read from simctl, user apps first', () => {
	const devices = JSON.stringify({ devices: {
		'com.apple.CoreSimulator.SimRuntime.iOS-26-4': [{ udid: 'A', name: 'Phone', state: 'Booted' }, { udid: 'B', name: 'Off', state: 'Shutdown' }],
		'custom.runtime': [{ udid: 'C', name: 'Other', state: 'Booted' }],
	} });
	expect(sources.parseBooted(devices)).toEqual([{ udid: 'A', name: 'Phone', runtime: 'iOS 26.4' }, { udid: 'C', name: 'Other', runtime: 'custom.runtime' }]);
	const apps = JSON.stringify({
		'com.apple.Preferences': { CFBundleExecutable: 'Preferences', CFBundleDisplayName: 'Settings', ApplicationType: 'System' },
		'dev.example.Zeta': { CFBundleExecutable: 'Zeta', CFBundleName: 'Zeta', ApplicationType: 'User' },
		'dev.example.Alpha': { CFBundleExecutable: 'AlphaApp', CFBundleDisplayName: 'Alpha', ApplicationType: 'User' },
		'dev.example.Bad': { CFBundleExecutable: 'Bad"Name', ApplicationType: 'User' },
		'dev.example.None': { ApplicationType: 'User' },
	});
	expect(sources.parseApps(apps)).toEqual([
		{ bundleId: 'dev.example.Alpha', executable: 'AlphaApp', name: 'Alpha', user: true },
		{ bundleId: 'dev.example.Zeta', executable: 'Zeta', name: 'Zeta', user: true },
		{ bundleId: 'com.apple.Preferences', executable: 'Preferences', name: 'Settings', user: false },
	]);
});
