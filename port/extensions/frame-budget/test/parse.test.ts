import { expect, test } from 'bun:test';

const { compilePatterns, parseLine } = require('../lib/patterns');
const { FrameAssembler } = require('../lib/frames');
const { parseNdjsonLine, parseTimestamp, SignpostPairer, predicate, simulatorStreamArgs } = require('../lib/signpost');
const manifest = require('../package.json');

const defaults = manifest.contributes.configuration.properties['rscode.frameBudget.patterns'].default;

test('the default pattern reads a tagged stage time, with or without a frame id', () => {
	const { patterns, errors } = compilePatterns(defaults);
	expect(errors).toEqual([]);
	expect(parseLine(patterns, '[perf] detector: 10.25 ms')).toEqual([{ stage: 'detector', ms: 10.25, frame: undefined }]);
	expect(parseLine(patterns, '12:00:01 [Timing] frame=42 inference=9,5ms')).toEqual([{ stage: 'inference', ms: 9.5, frame: '42' }]);
	expect(parseLine(patterns, 'detector took 10 ms')).toEqual([]);
});

test('a multi-stage pattern gives one sample per stage group that matched, in the units it names', () => {
	const { patterns, errors } = compilePatterns([
		{ label: 'Window', pattern: '^STATS #(?<id>\\d+)(?=(?:.*?\\bdet=(?<det>[\\d.]+))?)(?=(?:.*?\\binf=(?<inf>[\\d.]+))?)(?=(?:.*?\\bpost=(?<post>[\\d.]+))?)', stages: ['det', 'inf', 'post'], frame: 'id' },
		{ pattern: 'step (?<stage>\\w+) (?<ms>[\\d.]+)', unit: 'us' },
	]);
	expect(errors).toEqual([]);
	// Order of the keys does not matter, and a stage the line lacks gives no sample.
	expect(parseLine(patterns, 'STATS #7 post=1.5 det=10 other=3')).toEqual([{ stage: 'det', ms: 10, frame: '7' }, { stage: 'post', ms: 1.5, frame: '7' }]);
	expect(parseLine(patterns, 'step blur 2500')).toEqual([{ stage: 'blur', ms: 2.5, frame: undefined }]);
	expect(parseLine(patterns, 'STATS #8 nothing')).toEqual([]);
});

test('patterns that do not compile or lack their groups are reported, and the others still work', () => {
	const { patterns, errors } = compilePatterns([
		{ label: 'Broken', pattern: '(' },
		{ label: 'No groups', pattern: 'x (?<ms>\\d+)' },
		{ label: 'Missing stage group', pattern: '(?<a>\\d+)', stages: ['a', 'b'] },
		{ label: 'Bad frame', pattern: '(?<stage>\\w+) (?<ms>\\d+)', frame: 'nope' },
		{ label: 'Bad unit', pattern: '(?<stage>\\w+) (?<ms>\\d+)', unit: 'min' },
		{ pattern: '(?<stage>\\w+)=(?<ms>\\d+)', flags: 'gy' },
		null,
	]);
	expect(errors.map((error: string) => error.split(':')[0])).toEqual(['Broken', 'No groups', 'Missing stage group', 'Bad frame', 'Bad unit', 'Pattern 7']);
	expect(patterns).toHaveLength(1);
	expect(patterns[0].regex.flags).toBe('');
	expect(parseLine(patterns, 'a=1')).toEqual([{ stage: 'a', ms: 1, frame: undefined }]);
});

test('frames: one id joins its samples, a multi-stage line is a frame, a repeated anonymous stage starts the next', () => {
	const done: any[] = [];
	const frames = new FrameAssembler((frame: any) => done.push({ id: frame.id, t: frame.t, stages: Object.fromEntries(frame.stages) }), { maxOpen: 2, idleMs: 100 });
	frames.add([{ stage: 'a', ms: 1, frame: '1' }], 0);
	frames.add([{ stage: 'a', ms: 2, frame: '2' }], 1);
	frames.add([{ stage: 'b', ms: 3, frame: '1' }], 2);
	frames.add([{ stage: 'b', ms: 1, frame: '1' }], 3);
	frames.add([{ stage: 'a', ms: 4, frame: '3' }], 4);
	expect(done).toEqual([{ id: '1', t: 0, stages: { a: 1, b: 4 } }]);
	frames.add([{ stage: 'x', ms: 5 }, { stage: 'y', ms: 6 }], 5);
	expect(done.at(-1)).toEqual({ id: undefined, t: 5, stages: { x: 5, y: 6 } });
	frames.add([{ stage: 'p', ms: 1 }], 10);
	frames.add([{ stage: 'q', ms: 2 }], 11);
	frames.add([{ stage: 'p', ms: 3 }], 12);
	expect(done.at(-1)).toEqual({ id: undefined, t: 10, stages: { p: 1, q: 2 } });
	frames.flush(60);
	expect(done).toHaveLength(3);
	frames.flush(200);
	expect(done.slice(3)).toEqual([{ id: '2', t: 1, stages: { a: 2 } }, { id: '3', t: 4, stages: { a: 4 } }, { id: undefined, t: 12, stages: { p: 3 } }]);
	expect(frames.pending).toBe(0);
});

test('a signpost line keeps its 64-bit id exactly, and its timestamp to the microsecond', () => {
	expect(parseTimestamp('2026-01-01 10:00:00.123456+0100')).toBe(Date.UTC(2026, 0, 1, 9, 0, 0) + 123.456);
	expect(parseTimestamp('2026-01-01 10:00:00-02:30')).toBe(Date.UTC(2026, 0, 1, 12, 30, 0));
	expect(parseTimestamp('yesterday')).toBeUndefined();
	const line = (id: string, type: string, time: string, extra = '') => `{"eventType":"signpostEvent","signpostID":${id},"signpostType":"${type}","signpostName":"detect","subsystem":"dev.example","category":"PointsOfInterest","processID":7,"processImagePath":"/x/Probe.app/Probe","timestamp":"2026-01-01 10:00:${time}+0000","eventMessage":"${extra}"}`;
	const begin = parseNdjsonLine(line('17216892719917625070', 'begin', '00.000100', 'frame=9'));
	expect(begin).toMatchObject({ kind: 'signpost', type: 'begin', id: '17216892719917625070', name: 'detect', pid: 7, process: 'Probe', subsystem: 'dev.example', category: 'PointsOfInterest', message: 'frame=9' });
	expect(parseNdjsonLine(line('17216892719917625071', 'end', '00.000200')).id).toBe('17216892719917625071');
	expect(parseNdjsonLine('Filtering the log data using "subsystem == x"')).toBeUndefined();
	expect(parseNdjsonLine('{"eventType":"logEvent","eventMessage":"[perf] a: 1ms","timestamp":"2026-01-01 10:00:00.5+0000"}')).toMatchObject({ kind: 'log', text: '[perf] a: 1ms' });
	expect(parseNdjsonLine('{broken')).toBeUndefined();
});

test('signposts pair by process, id and name, also interleaved, and lost ends are counted, not paired wrongly', () => {
	const intervals: any[] = [];
	const pairer = new SignpostPairer((item: any) => intervals.push([item.name, Math.round(item.ms * 1000) / 1000, item.frame]), { maxOpen: 3, maxAgeMs: 50 });
	const event = (type: string, id: string, name: string, time: number, message = '', pid = 1) => ({ kind: 'signpost', type, id, name, time, pid, message });
	// Two ids that a double cannot tell apart stay apart.
	pairer.push(event('begin', '17216892719917625070', 'a', 0, 'frame 1'));
	pairer.push(event('begin', '17216892719917625071', 'a', 1, 'frame 2'));
	pairer.push(event('begin', '17216892719917625070', 'b', 2));
	pairer.push(event('end', '17216892719917625071', 'a', 4.5));
	pairer.push(event('end', '17216892719917625070', 'a', 5));
	pairer.push(event('end', '17216892719917625070', 'b', 6));
	expect(intervals).toEqual([['a', 3.5, '2'], ['a', 5, '1'], ['b', 4, undefined]]);
	// The same id in another process is another interval; an end without a begin is an orphan.
	pairer.push(event('begin', '5', 'a', 10, '', 1));
	pairer.push(event('begin', '5', 'a', 11, '', 2));
	pairer.push(event('end', '5', 'a', 12, '', 2));
	pairer.push(event('end', '6', 'a', 12));
	expect(intervals.at(-1)).toEqual(['a', 1, undefined]);
	expect(pairer.orphans).toBe(1);
	// The id is used again once its interval ended (ids wrap and are reused); a begin without an end is replaced.
	pairer.push(event('begin', '5', 'a', 13, '', 1));
	pairer.push(event('end', '5', 'a', 14, '', 1));
	expect(intervals.at(-1)).toEqual(['a', 1, undefined]);
	expect(pairer.unmatched).toBe(1);
	// More open than maxOpen: the oldest goes.
	for (let id = 100; id < 104; id++) pairer.push(event('begin', String(id), 'c', 20 + id / 100));
	expect(pairer.open.size).toBe(3);
	expect(pairer.unmatched).toBe(2);
	pairer.push(event('end', '100', 'c', 30));
	expect(pairer.orphans).toBe(2);
	// Begins far behind the newest event expire.
	for (let index = 0; index < 256; index++) pairer.push(event('event', 'e', 'tick', 100));
	pairer.push(event('end', '999', 'z', 100));
	for (let index = 0; index < 255; index++) pairer.push(event('end', 'none', 'z', 100));
	expect(pairer.open.size).toBe(0);
});

test('only the named signposts pass a name filter, and the predicate quotes only safe values', () => {
	const intervals: any[] = [];
	const pairer = new SignpostPairer((item: any) => intervals.push(item.name), { names: new Set(['keep']) });
	for (const name of ['keep', 'drop']) {
		pairer.push({ type: 'begin', id: '1', name, time: 0, pid: 1 });
		pairer.push({ type: 'end', id: '1', name, time: 1, pid: 1 });
	}
	expect(intervals).toEqual(['keep']);
	expect(predicate({ process: 'Probe', subsystem: 'dev.example', category: '' })).toBe('process == "Probe" AND subsystem == "dev.example"');
	expect(() => predicate({ process: 'a" OR 1 == 1 OR "' })).toThrow();
	expect(simulatorStreamArgs('U', {})).toEqual(['simctl', 'spawn', 'U', 'log', 'stream', '--style', 'ndjson', '--level', 'info', '--signpost']);
	expect(simulatorStreamArgs('U', { category: 'PointsOfInterest' }).slice(-2)).toEqual(['--predicate', 'category == "PointsOfInterest"']);
});

test('the patterns setting stays open to configurationDefaults of other extensions, and an untrusted workspace cannot set it', () => {
	const properties = manifest.contributes.configuration.properties;
	const setting = properties['rscode.frameBudget.patterns'];
	// native/crates/config/src/registry.rs::register_configuration_defaults drops a default for other scopes.
	expect(['window', 'resource', 'machine-overridable', 'language-overridable']).toContain(setting.scope);
	expect(setting.disallowConfigurationDefault).toBeUndefined();
	expect(Object.keys(setting.items.properties).sort()).toEqual(['flags', 'frame', 'label', 'pattern', 'stages', 'unit']);
	expect(setting.items.required).toEqual(['pattern']);
	for (const name of ['budgetMs', 'frameStage', 'windowFrames', 'signpostSubsystem', 'signpostCategory', 'signpostNames', 'launchArguments']) {
		expect(properties[`rscode.frameBudget.${name}`].scope).toBe('window');
		expect(properties[`rscode.frameBudget.${name}`].disallowConfigurationDefault).toBeUndefined();
	}
	expect(properties['rscode.frameBudget.budgetMs'].default).toBe(33.3);
	expect(manifest.capabilities.untrustedWorkspaces.restrictedConfigurations).toEqual(['rscode.frameBudget.patterns', 'rscode.frameBudget.launchArguments']);
});
