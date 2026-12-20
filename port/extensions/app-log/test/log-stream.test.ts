import { beforeEach, expect, test } from 'bun:test';
import { reset, state, vscode } from './vscode-mock';

const { LogStream, ENTER_NAME } = require('../lib/log-stream');
const booted = (...devices: [string, string][]) => JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-4': devices.map(([udid, name]) => ({ udid, name, state: 'Booted' })) } });
const apps = JSON.stringify({
	'dev.example.Probe': { CFBundleExecutable: 'Probe', CFBundleDisplayName: 'Probe', ApplicationType: 'User' },
	'com.apple.mobilesafari': { CFBundleExecutable: 'MobileSafari', CFBundleDisplayName: 'Safari', ApplicationType: 'System' },
});

let calls: { file: string; args: string[]; options: any }[];
let devices: string;
let streams: { options: any; finish: (result: any) => void; signal: AbortSignal }[];
let ingested: [string, string, string][];
let streaming: boolean[];
let pickedItems: any[][];

function create() {
	const exec = {
		capture: async (file: string, args: string[], options: any = {}) => {
			calls.push({ file, args, options });
			if (args[1] === 'list') return { code: 0, stdout: devices };
			if (args[1] === 'listapps') return { code: 0, stdout: '{ plist }' };
			if (file.endsWith('plutil')) return { code: options.input === '{ plist }' ? 0 : 1, stdout: apps };
			throw new Error('unexpected ' + args.join(' '));
		},
		stream: (file: string, args: string[], options: any) => {
			calls.push({ file, args, options });
			return new Promise(resolve => {
				const entry = { options, signal: options.signal, finish: resolve };
				options.signal.addEventListener('abort', () => resolve({ code: null, aborted: true }));
				streams.push(entry);
			});
		},
	};
	return new LogStream({ vscode, exec, ingest: (...line: [string, string, string]) => ingested.push(line), setStreaming: (on: boolean) => streaming.push(on) });
}

beforeEach(() => {
	reset();
	calls = [];
	streams = [];
	ingested = [];
	streaming = [];
	pickedItems = [];
	devices = booted(['UDID-1', 'Phone']);
	state.picks.push(items => (pickedItems.push(items), items[0]));
});

test.skipIf(process.platform !== 'darwin')('attaching follows the chosen app in the only booted simulator, unified log lines become App Log lines', async () => {
	const stream = create();
	await stream.attach();
	expect(calls.map(call => [call.file, ...call.args].join(' '))).toEqual([
		'/usr/bin/xcrun simctl list devices booted -j',
		'/usr/bin/xcrun simctl listapps UDID-1',
		'/usr/bin/plutil -convert json -o - -- -',
		'/usr/bin/xcrun simctl spawn UDID-1 log stream --style ndjson --level debug --predicate process == "Probe"',
	]);
	expect(pickedItems[0].map((item: any) => item.label)).toEqual(['Probe', 'System Apps', 'Safari', ENTER_NAME]);
	expect(streaming).toEqual([true]);
	const { onLine } = streams[0].options;
	onLine('Filtering the log data using "process == \\"Probe\\""');
	onLine(JSON.stringify({ messageType: 'Default', eventMessage: '[Analytics] tap' }));
	onLine(JSON.stringify({ messageType: 'Error', eventMessage: 'failure' }));
	expect(ingested).toEqual([['stream', 'stdout', '[Analytics] tap'], ['stream', 'stderr', 'failure']]);
	streams[0].finish({ code: 0 });
	await Bun.sleep(0);
	expect(streaming).toEqual([true, false]);
	expect(state.status[0]).toContain('ended');
});

test.skipIf(process.platform !== 'darwin')('attaching again stops the previous stream; Stop ends the current one', async () => {
	const stream = create();
	await stream.attach();
	state.picks.push(items => items[0]);
	await stream.attach();
	expect(streams[0].signal.aborted).toBe(true);
	expect(streams[1].signal.aborted).toBe(false);
	await Bun.sleep(0);
	expect(state.status).toEqual([]);
	stream.stop();
	expect(streams[1].signal.aborted).toBe(true);
	await Bun.sleep(0);
	expect(streaming).toEqual([true, false, true, false]);
	stream.dispose();
});

test.skipIf(process.platform !== 'darwin')('with several booted simulators the user picks one; a typed process name is checked', async () => {
	devices = booted(['UDID-1', 'Phone'], ['UDID-2', 'Tablet']);
	state.picks.length = 0;
	state.picks.push(items => items[1], items => items.find((item: any) => item.label === ENTER_NAME));
	state.input = 'Bad"Name';
	const stream = create();
	await stream.attach();
	expect(streams).toHaveLength(0);
	state.picks.push(items => items[1], items => items.find((item: any) => item.label === ENTER_NAME));
	state.input = 'Helper Process';
	await stream.attach();
	expect(streams[0].options.signal).toBeDefined();
	expect(calls.at(-1)!.args.slice(2, 3)).toEqual(['UDID-2']);
	expect(calls.at(-1)!.args.at(-1)).toBe('process == "Helper Process"');
	stream.dispose();
});

test.skipIf(process.platform !== 'darwin')('no booted simulator, a cancelled pick or a remote window starts nothing', async () => {
	devices = booted();
	const stream = create();
	await stream.attach();
	expect(state.messages[0]).toContain('no simulator is booted');
	devices = booted(['UDID-1', 'Phone']);
	state.picks.length = 0;
	state.picks.push(() => undefined);
	await stream.attach();
	vscode.env.remoteName = 'ssh-remote';
	try {
		await stream.attach();
	} finally {
		vscode.env.remoteName = undefined;
	}
	expect(state.messages[1]).toContain('local Mac');
	expect(streams).toHaveLength(0);
	expect(streaming).toEqual([]);
});
