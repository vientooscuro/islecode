import { expect, test } from 'bun:test';

const core = require('../webview/core');
const manifest = require('../package.json');
const defaults = manifest.contributes.configuration.properties['rscode.appLog.eventPatterns'].default;
const { patterns, errors } = core.compilePatterns(defaults);
const event = (text: string) => core.classify(text, patterns);

test('the default event patterns all compile and each has a label', () => {
	expect(errors).toEqual([]);
	expect(patterns).toHaveLength(defaults.length);
	expect(defaults.every((entry: any) => entry.label && entry.pattern.includes('(?<event>'))).toBe(true);
});

test('a JSON line names its event by the event key, before a name key, with the object as params', () => {
	expect(event('{"event":"screen_view","params":{"screen":"home"}}')).toEqual({ event: 'screen_view', params: '{"event":"screen_view","params":{"screen":"home"}}' });
	expect(event('2026-01-01 10:00:00 Probe[12:34] {"name":"item","event_name":"cart_add"}')?.event).toBe('cart_add');
	expect(event('{"eventName": "sign_in", "ok": true}')?.event).toBe('sign_in');
	expect(event('{"name":"button_tap","value":1}')?.event).toBe('button_tap');
	expect(event('{"event":"multi\nline"}')).toBeNull();
	expect(event('{"event":"open", "params": {\n  "a": 1\n}}')?.event).toBe('open');
	expect(event('{"event":"no closing brace"')).toBeNull();
	expect(event('{"event":""}')).toBeNull();
});

test('a bracketed tag or an event prefix names the event, case-insensitively', () => {
	expect(event('[Analytics] purchase_tap {"price": 1}')).toEqual({ event: 'purchase_tap', params: '{"price": 1}' });
	expect(event('12:00 [analytics]: paywall.shown')).toEqual({ event: 'paywall.shown' });
	expect(event('[Event] onboarding/step:2 extra')?.event).toBe('onboarding/step:2');
	expect(event('[Tracking] tab_open')?.event).toBe('tab_open');
	expect(event('Analytics event: export_done {"ms": 12}')).toEqual({ event: 'export_done', params: '{"ms": 12}' });
	expect(event('tracking event = "share_tap"')?.event).toBe('share_tap');
	// A tag comes before an event key in its params.
	expect(event('[Analytics] purchase {"event": "inner"}')?.event).toBe('purchase');
});

test("Firebase Analytics' debug log names the event by its name field", () => {
	const line = '[FirebaseAnalytics][I-ACS023051] Logging event: origin, name, params: app, screen_view, {\n    ga_event_origin (_o) = app;\n}';
	expect(event(line)?.event).toBe('screen_view');
	expect(event(line)?.params).toStartWith('{');
});

test('plain lines, look-alikes and long lines are no events', () => {
	for (const text of ['Loaded 3 items', 'The event loop is idle', '[Network] GET 200', 'name: value', '', '{"other":"x"}']) {
		expect(event(text)).toBeNull();
	}
	const long = '{"event":"late"}'.padStart(core.MATCH_LIMIT + 100, ' ');
	expect(event(long)).toBeNull();
});

test('a pattern without an event group, with a bad expression or without a pattern is reported and skipped', () => {
	const result = core.compilePatterns([
		{ pattern: '(?<name>x)', label: 'No group' },
		{ pattern: '(?<event>[', label: 'Broken' },
		{ label: 'Empty' },
		{ pattern: '^custom:(?<event>\\w+)', flags: 'gi' },
		'not an object',
	]);
	expect(result.patterns).toHaveLength(1);
	expect(result.errors).toHaveLength(4);
	expect(result.errors[0]).toStartWith('No group:');
	expect(result.errors[1]).toStartWith('Broken:');
	expect(result.errors[2]).toStartWith('Empty:');
	expect(result.errors[3]).toStartWith('Pattern 5:');
	// g and y are dropped, so a pattern keeps no lastIndex between lines.
	expect(core.classify('CUSTOM:one', result.patterns)?.event).toBe('one');
	expect(core.classify('CUSTOM:one', result.patterns)?.event).toBe('one');
	expect(core.compilePatterns(undefined)).toEqual({ patterns: [], errors: [] });
});

test('classifyRecord classifies a record once', () => {
	const record: any = { text: '[Analytics] a', event: undefined };
	let calls = 0;
	const counting = [{ regex: { exec: (text: string) => (calls++, /(?<event>a)$/.exec(text)) } }];
	expect(core.classifyRecord(record, counting).event).toBe('a');
	core.classifyRecord(record, counting);
	expect(calls).toBe(1);
	const plain: any = { text: 'x', event: undefined };
	expect(core.classifyRecord(plain, patterns).event).toBeNull();
});

test('the ring buffer keeps the newest items, evicts the oldest and resizes to the newest', () => {
	const ring = new core.RingBuffer(3);
	expect([ring.push(1), ring.push(2), ring.push(3)]).toEqual([undefined, undefined, undefined]);
	expect(ring.push(4)).toBe(1);
	expect(ring.push(5)).toBe(2);
	expect(ring.toArray()).toEqual([3, 4, 5]);
	expect([ring.at(0), ring.at(2), ring.at(3), ring.at(-1)]).toEqual([3, 5, undefined, undefined]);
	ring.resize(2);
	expect(ring.toArray()).toEqual([4, 5]);
	ring.resize(4);
	ring.push(6);
	expect(ring.toArray()).toEqual([4, 5, 6]);
	ring.clear();
	expect([ring.size, ring.toArray()]).toEqual([0, []]);
});

test('the filter text works like the Output filter: commas, ! excludes, quotes keep commas, case ignored', () => {
	const parsed = core.parseFilter(' Error , !Heartbeat,"a,b", ! ,');
	expect(parsed.include.map((pattern: RegExp) => pattern.source)).toEqual(['Error', '"a,b"']);
	expect(parsed.exclude.map((pattern: RegExp) => pattern.source)).toEqual(['Heartbeat']);
	expect(parsed.include[0].flags).toBe('i');
	expect(core.parseFilter('a.b(c)').include[0].test('A.B(C)')).toBe(true);
	expect(core.parseFilter('a.b').include[0].test('axb')).toBe(false);
	expect(core.parseFilter('')).toEqual({ include: [], exclude: [] });
});

const records = [
	{ text: 'Started', event: null },
	{ text: '[Analytics] screen_view home', event: 'screen_view' },
	{ text: '[Analytics] heartbeat', event: 'heartbeat' },
	{ text: 'Error: disk full', event: null },
	{ text: '[Analytics] purchase {"error": false}', event: 'purchase' },
];
const visible = (filter: any) => records.filter(record => core.shown(record, { mode: 'all', visibility: new core.Visibility(), include: [], exclude: [], ...filter })).map(record => record.text);

test('the filter includes, excludes, hides events and the Other Lines, and has an events only mode', () => {
	expect(visible({})).toHaveLength(5);
	expect(visible({ ...core.parseFilter('error') })).toEqual(['Error: disk full', '[Analytics] purchase {"error": false}']);
	expect(visible({ ...core.parseFilter('error, !analytics') })).toEqual(['Error: disk full']);
	// A pattern also matches the event name.
	expect(visible({ ...core.parseFilter('screen_') })).toEqual(['[Analytics] screen_view home']);
	expect(visible({ visibility: new core.Visibility({ hidden: ['heartbeat'] }) })).not.toContain('[Analytics] heartbeat');
	expect(visible({ visibility: new core.Visibility({ hidden: [core.OTHER] }) })).toEqual(records.filter(record => record.event).map(record => record.text));
	expect(visible({ mode: 'events' })).toEqual(records.filter(record => record.event).map(record => record.text));
	expect(visible({ mode: 'events', ...core.parseFilter('!purchase') })).toEqual(['[Analytics] screen_view home', '[Analytics] heartbeat']);
});

test('Only This, Hide All and Show All set which events show, including the events that appear later', () => {
	const visibility = new core.Visibility();
	visibility.only('purchase');
	expect(visible({ visibility })).toEqual(['[Analytics] purchase {"error": false}']);
	expect(visibility.isHidden('appears_later')).toBe(true);
	visibility.set('heartbeat', true);
	expect(visible({ visibility })).toEqual(['[Analytics] heartbeat', '[Analytics] purchase {"error": false}']);
	visibility.only(core.OTHER);
	expect(visible({ visibility })).toEqual(['Started', 'Error: disk full']);
	visibility.set(core.OTHER, false);
	visibility.hideAll();
	expect([visible({ visibility }), visibility.isHidden('appears_later')]).toEqual([[], true]);
	visibility.set(core.OTHER, true);
	visibility.hideAll();
	expect(visible({ visibility })).toEqual(['Started', 'Error: disk full']);
	visibility.toggle('screen_view');
	expect(visible({ visibility })).toContain('[Analytics] screen_view home');
	visibility.showAll();
	expect([visible({ visibility }).length, visibility.isHidden('appears_later')]).toEqual([5, false]);
	visibility.toggle('heartbeat');
	const saved = new core.Visibility(JSON.parse(JSON.stringify(visibility)));
	expect([saved.isHidden('heartbeat'), saved.isHidden('purchase'), saved.hideNew]).toEqual([true, false, false]);
});

test('event counts follow the kept lines and sort by name, count or last seen', () => {
	const stats = new core.EventStats();
	const add = (event: string | null, time: number) => stats.add({ event, time });
	add('b', 1);
	add('a', 2);
	add('b', 3);
	add('c', 5);
	add(null, 6);
	add('a', 4);
	add('c', 2);
	add('c', 1);
	const names = (order: string, visibility?: any) => stats.sorted(order, visibility).map((row: any) => row.name);
	expect(names('name')).toEqual(['a', 'b', 'c']);
	expect(names('count')).toEqual(['c', 'a', 'b']);
	expect(names('last')).toEqual(['c', 'a', 'b']);
	expect(stats.sorted('count')[0]).toEqual({ name: 'c', count: 3, last: 5 });
	expect(stats.count(core.OTHER)).toBe(1);
	// Ties go by name.
	add('d', 5);
	add('d', 5);
	add('d', 5);
	expect(names('count').slice(0, 2)).toEqual(['c', 'd']);
	expect(names('last').slice(0, 2)).toEqual(['c', 'd']);
	stats.remove({ event: 'b' });
	stats.remove({ event: 'b' });
	expect(names('name')).toEqual(['a', 'c', 'd']);
	// A hidden event stays listed without lines, so that it can be shown again.
	expect(names('name', new core.Visibility({ hidden: ['b', core.OTHER] }))).toEqual(['a', 'b', 'c', 'd']);
	stats.remove({ event: null });
	expect(stats.count(core.OTHER)).toBe(0);
	stats.clear();
	expect(names('name')).toEqual([]);
});

test('the event patterns setting stays open to configurationDefaults of other extensions', () => {
	const setting = manifest.contributes.configuration.properties['rscode.appLog.eventPatterns'];
	// native/crates/config/src/registry.rs::register_configuration_defaults drops a default for other scopes.
	expect(['window', 'resource', 'machine-overridable', 'language-overridable']).toContain(setting.scope ?? 'window');
	expect(setting.disallowConfigurationDefault).toBeUndefined();
	expect(Object.keys(setting.items.properties).sort()).toEqual(['continuation', 'flags', 'label', 'pattern']);
	expect(setting.items.required).toEqual(['pattern']);
});

const group = (patterns: any[], lines: [string, string, string][]) => {
	const classifier = new core.Classifier(core.compilePatterns(patterns).patterns);
	const records = lines.map(([source, stream, text], index) => ({ seq: index + 1, time: index, source, stream, text, event: undefined as any }));
	const owners = records.map(record => classifier.classify(record).seq);
	return { records, owners };
};
const jsonBody = [{ pattern: '^EVENT (?<event>\\w+)$', continuation: '^\\s*[{}"\\[\\]]' }];

test('continuation lines from the same source and stream join the event line until a line does not match', () => {
	const { records, owners } = group(jsonBody, [
		['debug', 'stdout', 'EVENT purchase'],
		['debug', 'stdout', '{'],
		['run', 'stdout', '{ from another source }'],
		['debug', 'stderr', '{ from another stream }'],
		['debug', 'stdout', '  "price": 1'],
		['debug', 'stdout', '}'],
		['debug', 'stdout', 'Loaded'],
		['debug', 'stdout', '{ after the group }'],
	]);
	expect(owners).toEqual([1, 1, 3, 4, 1, 1, 7, 8]);
	expect(records[0].body).toBe('{\n  "price": 1\n}');
	expect(records.map(record => record.event)).toEqual(['purchase', 'purchase', null, null, 'purchase', 'purchase', null, null]);
	expect(records[1].joined).toBe(records[0]);
	expect(records[6].joined).toBeUndefined();
	// Classified once: a second pass returns the same owners.
	const classifier = new core.Classifier([]);
	expect(records.map(record => classifier.classify(record).seq)).toEqual(owners);
});

test('a pattern without continuation, or a new event line, ends a group; a bad continuation is reported', () => {
	const { owners, records } = group([...jsonBody, { pattern: '^PLAIN (?<event>\\w+)$' }], [
		['run', 'stdout', 'EVENT one'], ['run', 'stdout', '{}'], ['run', 'stdout', 'EVENT two'], ['run', 'stdout', '"x"'],
		['run', 'stdout', 'PLAIN three'], ['run', 'stdout', '{}'],
	]);
	expect(owners).toEqual([1, 1, 3, 3, 5, 6]);
	expect([records[0].body, records[2].body, records[4].body]).toEqual(['{}', '"x"', undefined]);
	const result = core.compilePatterns([{ pattern: '(?<event>a)', continuation: '(', label: 'Bad' }, { pattern: '(?<event>b)', continuation: '' }]);
	expect(result.patterns).toEqual([]);
	expect(result.errors[0]).toStartWith('Bad: continuation:');
	expect(result.errors[1]).toContain('"continuation" must be a non-empty string');
});

test('a text filter sees the continuation lines of an event, and its body has a limit', () => {
	const record = { text: 'EVENT purchase', event: 'purchase', body: '{"sku": "gold"}' };
	const filter = (text: string) => core.shown(record, { mode: 'all', visibility: new core.Visibility(), ...core.parseFilter(text) });
	expect([filter('gold'), filter('!gold'), filter('silver')]).toEqual([true, false, false]);
	const { records } = group(jsonBody, [['run', 'stdout', 'EVENT big'], ...Array.from({ length: 3 }, () => ['run', 'stdout', '"' + 'x'.repeat(40000)] as [string, string, string])]);
	expect(records[0].body.length).toBe(core.MAX_BODY);
});
