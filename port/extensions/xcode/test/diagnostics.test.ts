import { expect, test } from 'bun:test';
const d = require('../lib/diagnostics');

const read = (values: Record<string, unknown>) => (name: string) => values[name];

test('nothing set means nothing added', () => {
	const diagnostics = d.fromSettings(read({}));
	expect(d.buildFlags(diagnostics)).toEqual([]);
	expect(d.launchEnvironment(diagnostics)).toEqual({});
	expect(d.launchArguments(diagnostics)).toEqual([]);
	expect(d.isActive(diagnostics)).toBe(false);
});

test('sanitizers are xcodebuild flags and only when on', () => {
	const diagnostics = d.fromSettings(read({ addressSanitizer: true, undefinedBehaviorSanitizer: true, threadSanitizer: false }));
	expect(d.buildFlags(diagnostics)).toEqual(['-enableAddressSanitizer', 'YES', '-enableUndefinedBehaviorSanitizer', 'YES']);
	expect(d.isActive(diagnostics)).toBe(true);
});

test('address and thread sanitizer exclude each other', () => {
	expect(d.validate(d.fromSettings(read({ addressSanitizer: true, threadSanitizer: true })))).toMatch(/Address Sanitizer and Thread Sanitizer cannot run together/);
	expect(d.validate(d.fromSettings(read({ addressSanitizer: true })))).toBeUndefined();
});

test('malloc options, zombies and the Main Thread Checker are launch environment', () => {
	const diagnostics = d.fromSettings(read({ mallocScribble: true, mallocGuardEdges: true, mallocStackLogging: true, zombieObjects: true, mainThreadChecker: true }));
	expect(d.launchEnvironment(diagnostics)).toEqual({
		MallocScribble: '1',
		MallocGuardEdges: '1',
		MallocStackLogging: '1',
		NSZombieEnabled: 'YES',
		DYLD_INSERT_LIBRARIES: '/Developer/usr/lib/libMainThreadChecker.dylib',
		MTC_RESET_INSERT_LIBRARIES: 'NO',
	});
});

test('the user environment wins and bad names are dropped', () => {
	const diagnostics = d.fromSettings(read({ mallocScribble: true, environment: { MallocScribble: '0', API_HOST: 'x y', 'bad name': '1', N: 5 }, launchArguments: ['-AppleLanguages', '(de)', 7, ''] }));
	expect(d.launchEnvironment(diagnostics)).toEqual({ MallocScribble: '0', API_HOST: 'x y' });
	expect(d.launchArguments(diagnostics)).toEqual(['-AppleLanguages', '(de)']);
});

test('the environment goes to a process under the prefix its tool passes on', () => {
	expect(d.prefixed({ A: '1' }, 'SIMCTL_CHILD_')).toEqual({ SIMCTL_CHILD_A: '1' });
	expect(d.prefixed({}, 'TEST_RUNNER_')).toEqual({});
});

test('flags go in front of the action', () => {
	expect(d.withFlags(['-scheme', 'S', 'build'], ['-enableAddressSanitizer', 'YES'])).toEqual(['-scheme', 'S', '-enableAddressSanitizer', 'YES', 'build']);
	const args = ['a', 'test'];
	expect(d.withFlags(args, [])).toBe(args);
});
