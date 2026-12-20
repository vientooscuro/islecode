import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { readSignposts, decode } = require('../lib/trace-xml');
const { importText, detect } = require('../lib/importer');
const { compilePatterns } = require('../lib/patterns');
const device = require('../lib/device');
const { Sources, parseBooted, parseSimulatorApps } = require('../lib/sources');
const { FrameBudgetModel } = require('../lib/model');
const { createTracker } = require('../lib/dap');

const immediate = async () => {};

// The shape of `xctrace export --xpath '...table[@schema="os-signpost"]'`: values written once with an id, then refs.
const eventsXml = `<?xml version="1.0"?>
<trace-query-result>
<node xpath='//trace-toc[1]/run[1]/data[1]/table[9]'><schema name="os-signpost"><col><mnemonic>time</mnemonic></col><col><mnemonic>thread</mnemonic></col><col><mnemonic>process</mnemonic></col><col><mnemonic>event-type</mnemonic></col><col><mnemonic>scope</mnemonic></col><col><mnemonic>identifier</mnemonic></col><col><mnemonic>name</mnemonic></col><col><mnemonic>format-string</mnemonic></col><col><mnemonic>backtrace</mnemonic></col><col><mnemonic>subsystem</mnemonic></col><col><mnemonic>category</mnemonic></col><col><mnemonic>message</mnemonic></col></schema>
<row><event-time id="1" fmt="00:00.000.000">1000000</event-time><thread id="2" fmt="Probe (0x1)"><tid id="3" fmt="0x1">1</tid><process id="4" fmt="Probe (701)"><pid id="5" fmt="701">701</pid></process></thread><process ref="4"/><event-type id="7" fmt="Begin">Begin</event-type><string id="8" fmt="Process">Process</string><os-signpost-identifier id="9" fmt="OS_SIGNPOST_ID_EXCLUSIVE">17216892719917625070</os-signpost-identifier><signpost-name id="10" fmt="detect">detect</signpost-name><format-string id="11" fmt="frame %d">frame %d</format-string><sentinel/><subsystem id="12" fmt="dev.example.probe">dev.example.probe</subsystem><category id="13" fmt="PointsOfInterest">PointsOfInterest</category><os-log-metadata id="14" fmt="frame 3 &amp; more"><narrative-text id="15" fmt="frame ">frame </narrative-text></os-log-metadata></row>
<row><event-time id="16" fmt="00:00.000.012">13500000</event-time><thread ref="2"/><process ref="4"/><event-type id="17" fmt="End">End</event-type><string ref="8"/><os-signpost-identifier ref="9"/><signpost-name ref="10"/><format-string ref="11"/><sentinel/><subsystem ref="12"/><category ref="13"/><sentinel/></row>
<row><event-time id="18" fmt="00:00.001">20000000</event-time><thread ref="2"/><process ref="4"/><event-type ref="7"/><string ref="8"/><os-signpost-identifier id="19" fmt="0x2">2</os-signpost-identifier><signpost-name id="20" fmt="other">other</signpost-name><sentinel/><sentinel/><subsystem id="21" fmt="com.example.system">com.example.system</subsystem><category ref="13"/><sentinel/></row>
<row><event-time id="22" fmt="00:00.002">25000000</event-time><thread ref="2"/><process ref="4"/><event-type ref="17"/><string ref="8"/><os-signpost-identifier ref="19"/><signpost-name ref="20"/><sentinel/><sentinel/><subsystem ref="21"/><category ref="13"/><sentinel/></row>
</node></trace-query-result>`;

const intervalsXml = `<?xml version="1.0"?>
<trace-query-result><node><schema name="OSSignpostIntervals"><col><mnemonic>start</mnemonic></col><col><mnemonic>duration</mnemonic></col><col><mnemonic>name</mnemonic></col><col><mnemonic>category</mnemonic></col><col><mnemonic>subsystem</mnemonic></col><col><mnemonic>start-message</mnemonic></col></schema>
<row><start-time id="1" fmt="00:00.000">0</start-time><duration id="2" fmt="9.00 ms">9000000</duration><signpost-name id="3" fmt="inference">inference</signpost-name><category id="4" fmt="PointsOfInterest">PointsOfInterest</category><subsystem id="5" fmt="dev.example.probe">dev.example.probe</subsystem><os-log-metadata id="6" fmt="frame=1"/></row>
<row><start-time id="7" fmt="00:00.033">33000000</start-time><duration id="8" fmt="11.50 ms">11500000</duration><signpost-name ref="3"/><category ref="4"/><subsystem ref="5"/><os-log-metadata id="9" fmt="frame=2"/></row>
</node></trace-query-result>`;

// The os-log table of `xctrace record --instrument os_log`, as exported.
const logXml = `<?xml version="1.0"?>
<trace-query-result>
<node xpath='//trace-toc[1]/run[1]/data[1]/table[1]'><schema name="os-log"><col><mnemonic>time</mnemonic></col><col><mnemonic>thread</mnemonic></col><col><mnemonic>process</mnemonic></col><col><mnemonic>message-type</mnemonic></col><col><mnemonic>format-string</mnemonic></col><col><mnemonic>backtrace</mnemonic></col><col><mnemonic>subsystem</mnemonic></col><col><mnemonic>category</mnemonic></col><col><mnemonic>message</mnemonic></col><col><mnemonic>emit-location</mnemonic></col></schema>
<row><event-time id="1" fmt="00:00.853.864">853864333</event-time><thread id="2" fmt="Main Thread (0x1) (Probe, pid: 7)"><tid id="3" fmt="0x1">1</tid><process id="4" fmt="Probe (7)"><pid id="5" fmt="7">7</pid></process></thread><process ref="4"/><event-type id="7" fmt="Info">Info</event-type><format-string id="8" fmt="%{public}@">%{public}@</format-string><sentinel/><subsystem id="9" fmt="dev.example.probe">dev.example.probe</subsystem><category id="10" fmt="report">report</category><os-log-metadata id="11" fmt="[perf] frame=146 detector: 11.00ms"><string id="12" fmt="[perf] frame=146 detector: 11.00ms">[perf] frame=146 detector: 11.00ms</string></os-log-metadata><return-location id="13" fmt="main  Probe"/></row>
<row><event-time id="14" fmt="00:00.878">878000000</event-time><thread ref="2"/><process ref="4"/><event-type ref="7"/><format-string ref="8"/><sentinel/><subsystem id="15" fmt="com.example.other">com.example.other</subsystem><category ref="10"/><os-log-metadata id="16" fmt="[perf] frame=147 detector: 99ms"/><return-location ref="13"/></row>
</node></trace-query-result>`;

test('an exported os-log table gives its messages to the patterns, filtered by subsystem', async () => {
	const added: any[] = [];
	const { patterns } = compilePatterns([{ pattern: '\\[perf\\] frame=(?<frame>\\d+) (?<stage>\\w+): (?<ms>[\\d.]+)ms' }]);
	const counts = await importText(logXml, { patterns, filter: { subsystem: 'dev.example.probe', names: new Set(['ignored for messages']) }, add: (samples: any[], t: number) => added.push([samples, t]), pause: immediate });
	expect(counts).toMatchObject({ kind: 'xml', lines: 1, samples: 1 });
	expect(added).toEqual([[[{ stage: 'detector', ms: 11, frame: '146' }], 853.864333]]);
});

test('an exported os-signpost table resolves refs at any depth and pairs begin and end rows', async () => {
	const { events, intervals } = await readSignposts(eventsXml, { pause: immediate, chunk: 3 });
	expect(intervals).toEqual([]);
	expect(events.map((event: any) => [event.type, event.id, event.name, event.time, event.pid, event.subsystem, event.message])).toEqual([
		['begin', '17216892719917625070', 'detect', 1, 'Probe (701)', 'dev.example.probe', 'frame 3 & more'],
		['end', '17216892719917625070', 'detect', 13.5, 'Probe (701)', 'dev.example.probe', ''],
		['begin', '2', 'other', 20, 'Probe (701)', 'com.example.system', ''],
		['end', '2', 'other', 25, 'Probe (701)', 'com.example.system', ''],
	]);
	expect(decode('&lt;a&gt; &#65;&#x42; &quot;')).toBe('<a> AB "');
});

test('Import reads an export, NDJSON or a text log into frames, filtered by the signpost settings', async () => {
	const added: any[] = [];
	const add = (samples: any[], t: number) => added.push([samples.map(sample => [sample.stage, sample.ms, sample.frame]), t]);
	const { patterns } = compilePatterns([{ pattern: '\\[perf\\] (?<stage>\\w+): (?<ms>[\\d.]+)ms' }]);
	expect(detect(eventsXml)).toBe('xml');
	let counts = await importText(eventsXml, { patterns, filter: { subsystem: 'dev.example.probe' }, add, pause: immediate });
	expect(counts).toMatchObject({ kind: 'xml', intervals: 1, unmatched: 0 });
	expect(added).toEqual([[[['detect', 12.5, '3']], 1]]);
	added.length = 0;
	await importText(intervalsXml, { patterns, filter: { names: new Set(['inference']) }, add, pause: immediate });
	expect(added).toEqual([[[['inference', 9, '1']], 0], [[['inference', 11.5, '2']], 33]]);
	added.length = 0;
	const ndjson = [
		'Filtering the log data using "category == x"',
		'{"eventType":"signpostEvent","signpostID":5,"signpostType":"begin","signpostName":"a","subsystem":"s","category":"c","processID":1,"timestamp":"2026-01-01 00:00:00.000000+0000","eventMessage":""}',
		'{"eventType":"logEvent","eventMessage":"[perf] b: 2.5ms","subsystem":"s","category":"c","timestamp":"2026-01-01 00:00:00.001000+0000"}',
		'{"eventType":"signpostEvent","signpostID":5,"signpostType":"end","signpostName":"a","subsystem":"s","category":"c","processID":1,"timestamp":"2026-01-01 00:00:00.004000+0000","eventMessage":""}',
		'{"eventType":"signpostEvent","signpostID":6,"signpostType":"begin","signpostName":"a","subsystem":"s","category":"c","processID":1,"timestamp":"2026-01-01 00:00:00.005000+0000","eventMessage":""}',
	].join('\n');
	expect(detect(ndjson)).toBe('ndjson');
	expect(detect('{"raw": "x"}')).toBe('text');
	counts = await importText(ndjson, { patterns, add, pause: immediate });
	expect(counts).toMatchObject({ kind: 'ndjson', samples: 2, intervals: 1, unmatched: 1 });
	const start = Date.UTC(2026, 0, 1);
	expect(added).toEqual([[[['b', 2.5, undefined]], start + 1], [[['a', 4, undefined]], start]]);
	added.length = 0;
	counts = await importText('2026-01-01 00:00:01.5+0000 [perf] c: 7ms\nnoise\r\n[perf] d: 1.25ms\n{"raw": "[perf] e: 3ms"}', { patterns, add, pause: immediate });
	expect(counts).toMatchObject({ kind: 'text', lines: 4, samples: 3 });
	expect(added).toEqual([[[['c', 7, undefined]], start + 1500], [[['d', 1.25, undefined]], null], [[['e', 3, undefined]], null]]);
});

test('devicectl and xctrace: devices, apps and the arguments of a console launch and a recording', () => {
	const devices = device.parseDevices(JSON.stringify({ result: { devices: [
		{ identifier: 'AAAA-1', visibilityClass: 'default', hardwareProperties: { udid: '0001-AB', marketingName: 'iPhone 15 Pro' }, deviceProperties: { name: 'Phone', osVersionNumber: '26.1' }, connectionProperties: { pairingState: 'paired', tunnelState: 'connected' } },
		{ identifier: 'BBBB-2', properties: { hardware: { udid: '0002' }, state: { name: 'Pad', osVersionNumber: { major: 18, minor: 2 } }, connection: { pairingState: 'unpaired', state: 'unavailable' } } },
		{ identifier: 'SIM', visibilityClass: 'simulators' },
	] } }));
	expect(devices).toEqual([
		{ id: 'AAAA-1', udid: '0001-AB', name: 'Phone', model: 'iPhone 15 Pro', os: '26.1', paired: true, connected: true },
		{ id: 'BBBB-2', udid: '0002', name: 'Pad', model: '', os: '18.2', paired: false, connected: false },
	]);
	expect(device.parseApps(JSON.stringify({ result: { apps: [
		{ bundleIdentifier: 'dev.example.system', name: 'Zed', builtByDeveloper: false, url: 'file:///x/Zed.app/' },
		{ bundleIdentifier: 'dev.example.probe', name: 'Probe Display', builtByDeveloper: true, url: 'file:///private/var/containers/Bundle/Application/1/Probe%20App.app/' },
		{ bundleIdentifier: 'bad id;rm', name: 'Bad' },
	] } }))).toEqual([
		{ bundleId: 'dev.example.probe', name: 'Probe Display', executable: 'Probe App', developer: true },
		{ bundleId: 'dev.example.system', name: 'Zed', executable: 'Zed', developer: false },
	]);
	expect(device.consoleLaunchArgs('AAAA-1', 'dev.example.probe', ['-perf', '-window', '1'])).toEqual(['devicectl', 'device', 'process', 'launch', '--console', '--terminate-existing', '--device', 'AAAA-1', 'dev.example.probe', '--', '-perf', '-window', '1']);
	expect(device.consoleLaunchArgs('AAAA-1', 'dev.example.probe')).toEqual(['devicectl', 'device', 'process', 'launch', '--console', '--terminate-existing', '--device', 'AAAA-1', 'dev.example.probe']);
	expect(() => device.consoleLaunchArgs('AAAA-1', 'a b')).toThrow();
	expect(() => device.consoleLaunchArgs('AAAA-1', 'a.b', ['x\0'])).toThrow();
	expect(device.recordArgs('0001-AB', 'Probe App', '/t/r.trace')).toEqual(['xctrace', 'record', '--device', '0001-AB', '--instrument', 'os_signpost', '--instrument', 'os_log', '--attach', 'Probe App', '--output', '/t/r.trace', '--no-prompt']);
	expect(parseBooted(JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-1': [{ udid: 'U1', name: 'iPhone', state: 'Booted' }, { udid: 'U2', name: 'Off', state: 'Shutdown' }] } }))).toEqual([{ udid: 'U1', name: 'iPhone', runtime: 'iOS 26.1' }]);
	expect(parseSimulatorApps(JSON.stringify({ 'dev.example.probe': { ApplicationType: 'User', CFBundleExecutable: 'Probe', CFBundleDisplayName: 'Probe' }, 'com.apple.x': { ApplicationType: 'System', CFBundleExecutable: 'X' } }))).toEqual([{ bundleId: 'dev.example.probe', executable: 'Probe', name: 'Probe' }]);
});

function fakeVscode(picks: ((items: any[]) => any)[] = [], input?: string) {
	const messages: string[] = [];
	return {
		messages,
		env: {},
		window: {
			showErrorMessage: async (text: string) => void messages.push(text),
			showQuickPick: async (items: any[]) => (picks.shift() ?? ((list: any[]) => list[0]))(items),
			showInputBox: async () => input,
			setStatusBarMessage: (text: string) => void messages.push(text),
		},
	};
}

test.skipIf(process.platform !== 'darwin')('Attach to Simulator Signposts streams the chosen app and pairs its signposts into frames', async () => {
	const calls: any[] = [];
	const lines = [
		'Filtering the log data using "process == \\"Probe\\""',
		'{"eventType":"signpostEvent","signpostID":17216892719917625070,"signpostType":"begin","signpostName":"detect","subsystem":"dev.example","category":"PointsOfInterest","processID":3,"timestamp":"2026-01-01 00:00:00.000000+0000","eventMessage":"frame=1"}',
		'{"eventType":"signpostEvent","signpostID":17216892719917625070,"signpostType":"end","signpostName":"detect","subsystem":"dev.example","category":"PointsOfInterest","processID":3,"timestamp":"2026-01-01 00:00:00.010000+0000","eventMessage":""}',
		'{"eventType":"logEvent","eventMessage":"[perf] frame=1 compose=4ms","subsystem":"dev.example","category":"PointsOfInterest","timestamp":"2026-01-01 00:00:00.011000+0000"}',
		'{"eventType":"signpostEvent","signpostID":9,"signpostType":"begin","signpostName":"detect","subsystem":"other","category":"PointsOfInterest","processID":3,"timestamp":"2026-01-01 00:00:00.012000+0000","eventMessage":"frame=2"}',
		'{"eventType":"signpostEvent","signpostID":9,"signpostType":"end","signpostName":"detect","subsystem":"other","category":"PointsOfInterest","processID":3,"timestamp":"2026-01-01 00:00:00.020000+0000","eventMessage":""}',
	];
	const exec = {
		capture: async (file: string, args: string[]) => {
			calls.push(args.slice(0, 2));
			if (args[1] === 'list') return { code: 0, stdout: JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-1': [{ udid: 'U1', name: 'iPhone', state: 'Booted' }] } }) };
			if (args[1] === 'listapps') return { code: 0, stdout: 'plist' };
			return { code: 0, stdout: JSON.stringify({ 'dev.example.probe': { ApplicationType: 'User', CFBundleExecutable: 'Probe', CFBundleName: 'Probe' } }) };
		},
		stream: async (file: string, args: string[], { onLine }: any) => {
			calls.push(args);
			for (const line of lines) onLine(line, 'stdout');
			return { code: 0 };
		},
	};
	const model = new FrameBudgetModel({ capacity: 10 });
	const running: any[] = [];
	const { patterns } = compilePatterns([{ pattern: '\\[perf\\] frame=(?<frame>\\d+) (?<stage>\\w+)=(?<ms>[\\d.]+)ms' }]);
	const vscode = fakeVscode();
	const sources = new Sources({ vscode, model, exec, setRunning: (label: any) => running.push(label), settings: () => ({ patterns, filter: { subsystem: 'dev.example', category: '', names: new Set() }, launchArguments: [] }) });
	await sources.attachSimulator();
	expect(calls.at(-1)).toEqual(['simctl', 'spawn', 'U1', 'log', 'stream', '--style', 'ndjson', '--level', 'info', '--signpost', '--predicate', 'process == "Probe" AND subsystem == "dev.example"']);
	expect(running).toEqual(['Simulator Signposts: Probe', undefined]);
	expect(model.source).toEqual({ label: 'Simulator Signposts: Probe', device: 'iPhone (iOS 26.1, Simulator)' });
	expect(model.frames().map((frame: any) => [frame.id, frame.parts.map(([stage, ms]: any) => [stage, Math.round(ms * 1000) / 1000])])).toEqual([['1', [['detect', 10], ['compose', 4]]]]);
	expect(vscode.messages).toEqual(['Frame Budget: Simulator Signposts: Probe ended.']);
});

test.skipIf(process.platform !== 'darwin')('Launch on Device with Console relaunches the chosen app with the launch arguments, unbuffered, and reads its lines', async () => {
	const root = mkdtempSync(join(tmpdir(), 'frame-budget-test-'));
	try {
		const streamed: any[] = [];
		const exec = {
			capture: async (file: string, args: string[]) => {
				const output = args[args.indexOf('--json-output') + 1];
				if (args[1] === 'list') writeFileSync(output, JSON.stringify({ result: { devices: [{ identifier: 'AAAA-1', hardwareProperties: { udid: '0001' }, deviceProperties: { name: 'Phone', osVersionNumber: '26.1' }, connectionProperties: { pairingState: 'paired', tunnelState: 'connected' } }] } }));
				else writeFileSync(output, JSON.stringify({ result: { apps: [{ bundleIdentifier: 'dev.example.probe', name: 'Probe', builtByDeveloper: true, url: 'file:///x/Probe.app/' }] } }));
				return { code: 0, stdout: '', stderr: '' };
			},
			stream: async (file: string, args: string[], options: any) => {
				streamed.push([args, options.env]);
				options.onLine('[perf] a: 10ms', 'stdout');
				options.onLine('[perf] b: 5ms', 'stdout');
				options.onLine('[perf] a: 11ms', 'stdout');
				return { code: 0 };
			},
		};
		const model = new FrameBudgetModel({ capacity: 10 });
		const { patterns } = compilePatterns([{ pattern: '\\[perf\\] (?<stage>\\w+): (?<ms>[\\d.]+)ms' }]);
		const sources = new Sources({ vscode: fakeVscode(), model, exec, tmp: root, settings: () => ({ patterns, filter: {}, launchArguments: ['-timing'] }) });
		await sources.launchOnDevice();
		expect(streamed).toEqual([[['devicectl', 'device', 'process', 'launch', '--console', '--terminate-existing', '--device', 'AAAA-1', 'dev.example.probe', '--', '-timing'], { DEVICECTL_CHILD_NSUnbufferedIO: 'YES' }]]);
		expect(model.source).toEqual({ label: 'Device Console: Probe', device: 'Phone, 26.1' });
		expect(model.frames().map((frame: any) => frame.total)).toEqual([15, 11]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test.skipIf(process.platform !== 'darwin')('Record Device Signposts records until Stop, then exports the os-signpost table and imports it', async () => {
	const root = mkdtempSync(join(tmpdir(), 'frame-budget-test-'));
	try {
		const calls: string[][] = [];
		let stopped = false;
		const exec = {
			capture: async (file: string, args: string[]) => {
				calls.push(args);
				if (args[0] === 'xctrace') {
					const xpath = args[args.indexOf('--xpath') + 1];
					writeFileSync(args[args.indexOf('--output') + 1], xpath.includes('os-log') ? logXml : eventsXml);
					return { code: 0, stdout: '', stderr: '' };
				}
				const output = args[args.indexOf('--json-output') + 1];
				if (args[1] === 'list') writeFileSync(output, JSON.stringify({ result: { devices: [{ identifier: 'AAAA-1', hardwareProperties: { udid: '0001' }, deviceProperties: { name: 'Phone' } }] } }));
				else writeFileSync(output, JSON.stringify({ result: { apps: [{ bundleIdentifier: 'dev.example.probe', name: 'Probe', url: 'file:///x/Probe.app/' }] } }));
				return { code: 0, stdout: '', stderr: '' };
			},
			stream: (file: string, args: string[], { signal }: any) => {
				calls.push(args);
				return new Promise(resolve => signal.addEventListener('abort', () => (stopped = true, resolve({ code: 0 }))));
			},
		};
		const model = new FrameBudgetModel({ capacity: 10 });
		const imported: any[] = [];
		const sources = new Sources({ vscode: fakeVscode([], 'Probe'), model, exec, tmp: root, settings: () => ({ patterns: [], filter: {}, launchArguments: [] }), importTrace: async (files: string[], source: any) => imported.push([files.map(file => require('node:fs').readFileSync(file, 'utf8').length), source]) });
		const recording = sources.recordDevice();
		for (let index = 0; index < 50 && !sources.current; index++) await new Promise(resolve => setTimeout(resolve, 5));
		expect(sources.current.label).toBe('Device Recording: Probe');
		sources.stop();
		await recording;
		expect(stopped).toBe(true);
		const record = calls.find(args => args[1] === 'record')!;
		expect(record.slice(0, 10)).toEqual(['xctrace', 'record', '--device', '0001', '--instrument', 'os_signpost', '--instrument', 'os_log', '--attach', 'Probe']);
		const exported = calls.filter(args => args[1] === 'export').map(args => args[args.indexOf('--xpath') + 1]);
		expect(exported).toEqual(['/trace-toc/run[@number="1"]/data/table[@schema="os-signpost"]', '/trace-toc/run[@number="1"]/data/table[@schema="os-log"]']);
		expect(imported).toEqual([[[eventsXml.length, logXml.length], { label: 'Device Recording: Probe', device: 'Phone' }]]);
		expect(require('node:fs').readdirSync(root)).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('a debug session\'s output events are joined into lines per stream', () => {
	const lines: string[] = [];
	const tracker = createTracker((line: string) => lines.push(line));
	tracker.onDidSendMessage({ type: 'event', event: 'output', body: { category: 'stdout', output: '[perf] a: 1' } });
	tracker.onDidSendMessage({ type: 'event', event: 'output', body: { category: 'stderr', output: 'err\n' } });
	tracker.onDidSendMessage({ type: 'event', event: 'output', body: { category: 'stdout', output: '0ms\r\nnext' } });
	tracker.onDidSendMessage({ type: 'event', event: 'output', body: { category: 'telemetry', output: 'x\n' } });
	tracker.onDidSendMessage({ type: 'response', body: { output: 'y\n' } });
	tracker.onExit();
	expect(lines).toEqual(['err', '[perf] a: 10ms', 'next']);
});

test.skipIf(process.platform === 'win32')('Stop interrupts a source with SIGINT and waits for it to exit, so that xctrace can save its trace', async () => {
	const { stream } = require('../lib/process');
	const controller = new AbortController();
	const lines: string[] = [];
	const done = stream('/bin/sh', ['-c', 'trap "echo saved-on-INT; exit 0" INT; echo ready; while :; do sleep 0.05; done'], { signal: controller.signal, onLine: (line: string) => lines.push(line) });
	for (let index = 0; index < 100 && !lines.length; index++) await new Promise(resolve => setTimeout(resolve, 10));
	controller.abort();
	expect(await done).toEqual({ code: 0, aborted: true });
	expect(lines).toEqual(['ready', 'saved-on-INT']);
	expect(await stream('/nonexistent/tool', [], { onLine() {} })).toEqual({ code: null, aborted: false });
});
