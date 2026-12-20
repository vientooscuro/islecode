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

test('a launch environment from another extension is names to strings, and only one library is inserted', () => {
	expect(d.checkLaunchEnvironment(undefined)).toBeUndefined();
	expect(d.checkLaunchEnvironment({ RS_SIMCAM_VIDEO: '/v.mov', _X1: '' })).toEqual({ RS_SIMCAM_VIDEO: '/v.mov', _X1: '' });
	for (const bad of [null, 'A=1', ['A'], 3]) expect(() => d.checkLaunchEnvironment(bad)).toThrow('must be an object');
	for (const name of ['lower', '1ST', 'A-B', 'A B', '']) expect(() => d.checkLaunchEnvironment({ [name]: 'x' })).toThrow('is not a variable name');
	expect(() => d.checkLaunchEnvironment({ A: 1 })).toThrow('value of A must be a string');
	expect(d.withLaunchEnvironment({ A: '1' }, undefined)).toEqual({ A: '1' });
	expect(d.withLaunchEnvironment({ A: '1', B: '2' }, { B: '3', DYLD_INSERT_LIBRARIES: '/k.dylib' })).toEqual({ A: '1', B: '3', DYLD_INSERT_LIBRARIES: '/k.dylib' });
	const checker = d.launchEnvironment({ ...d.fromSettings(read({ mainThreadChecker: true })) });
	expect(() => d.withLaunchEnvironment(checker, { DYLD_INSERT_LIBRARIES: '/k.dylib' })).toThrow('Main Thread Checker');
});
