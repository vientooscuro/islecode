import { expect, test } from 'bun:test';
const { parseStderr, parseCrashFile, atosPlans, parseAtos, firstUserFrame } = require('../lib/crash');

test('a Swift runtime error with a location', () => {
	const found = parseStderr('noise\nFatal error: Index out of range: file PreviewsApp/CrashingView.swift, line 6\n');
	expect(found).toEqual({ message: 'Fatal error: Index out of range:', file: 'PreviewsApp/CrashingView.swift', line: 6 });
});

test('a runtime error without a location and no error', () => {
	expect(parseStderr('Fatal error: Index out of range\n')).toEqual({ message: 'Fatal error: Index out of range' });
	expect(parseStderr('all fine')).toBeUndefined();
});

test('the crash file is parsed field by field and bounded', () => {
	const parsed = parseCrashFile('signal 5\nframe 1a2b 1000 /x/App.debug.dylib\nframe zz 1 /y\nnot a frame\n');
	expect(parsed).toEqual({ signal: 5, frames: [{ address: '0x1a2b', base: '0x1000', image: '/x/App.debug.dylib' }] });
	expect(parseCrashFile('frame 1 1 /a\n'.repeat(10000)).frames.length).toBeLessThanOrEqual(200);
});

test('atos is planned per image and skips system images and the kit', () => {
	const plans = atosPlans([
		{ address: '0x10', base: '0x1', image: '/app/App.debug.dylib' },
		{ address: '0x20', base: '0x1', image: '/app/App.debug.dylib' },
		{ address: '0x30', base: '0x9', image: '/usr/lib/libsystem.dylib' },
		{ address: '0x40', base: '0x5', image: '/k/RSPreviewKit.dylib' },
	]);
	expect(plans.length).toBe(1);
	expect(plans[0].args).toEqual(['atos', '-o', '/app/App.debug.dylib', '-arch', require('../lib/kit-build').ARCH, '-l', '0x1', '0x10', '0x20']);
});

test('atos output gives file and line; the first frame in the workspace wins', () => {
	const symbolicated = parseAtos('Swift runtime (in libswiftCore.dylib) (Array.swift:1)\nCrashingView.body.getter (in App.debug.dylib) (CrashingView.swift:6)\nother');
	expect(symbolicated[1]).toMatchObject({ file: 'CrashingView.swift', line: 6 });
	const found = firstUserFrame(symbolicated, name => (name === 'CrashingView.swift' ? '/w/CrashingView.swift' : undefined));
	expect(found).toMatchObject({ file: '/w/CrashingView.swift', line: 6 });
});

test('compiler-generated line zero never masks a real source location', () => {
	const frames = parseAtos('main (in App) (App.swift:0)\nfailed (in App) (CrashingView.swift:7)');
	expect(firstUserFrame(frames, (name: string) => name)).toMatchObject({ file: 'CrashingView.swift', line: 7 });
});
