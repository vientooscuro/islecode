import { expect, test } from 'bun:test';

const { createLog } = require('../lib/report-log');
const { readable } = require('../lib/link-errors');

// Printed by Xcode 27.3's ld and xcodebuild, with the paths shortened.
const LD = `Ld /dd/JourneyApp.build/Objects-normal/arm64/Binary/JourneyApp.debug.dylib normal arm64 (in target 'JourneyApp' from project 'JourneyApp')`;
const FAILED = '/w/JourneyApp.xcodeproj: JourneyApp: clang: error: linker command failed with exit code 1 (use -v to see invocation)';
const undefinedBlock = (arch: string) => `Undefined symbols for architecture ${arch}:
  "Foo.bar() -> Swift.Int", referenced from:
      JourneyApp.other() -> () in ContentView.o
  "_OBJC_CLASS_$_Gone", referenced from:
       in Tally.o
  "_missing_c", referenced from:
      _callsMissing in Tally.o
      _other in libKit.a[3](Other.o)
      ...
ld: symbol(s) not found for architecture ${arch}`;
function read(text: string) {
	const log = createLog({ roots: ['/w'], cwd: '/w', project: 'JourneyApp' });
	for (const line of text.split('\n')) log.append(line);
	return log;
}
const messages = (text: string) => [...read(text).issues.values()].map((issue: any) => `${issue.severity}: ${issue.message}`);

test('an undefined symbol names itself and its user, once for every architecture', () => {
	const log = read([LD.replaceAll('arm64', 'x86_64'), undefinedBlock('x86_64'), FAILED, '', LD, undefinedBlock('arm64'), FAILED].join('\n'));
	const issues = [...log.issues.values()] as any[];
	expect(issues.map(issue => issue.message)).toEqual([
		'Undefined symbol: Foo.bar() -> Swift.Int, used by JourneyApp.other() -> () in ContentView.o. Add the file, package or framework that defines it to the target.',
		'Undefined class: Gone, used in Tally.o. Add the file, package or framework that defines it to the target.',
		'Undefined symbol: missing_c, used by callsMissing in Tally.o and 2 more places. Add the file, package or framework that defines it to the target.',
	]);
	expect(issues[2]).toMatchObject({ severity: 'error', target: 'JourneyApp', link: { kind: 'undefined', name: '_missing_c', objects: [{ name: 'Tally.o' }, { name: 'Other.o', library: 'libKit.a' }] } });
	expect(log.rows.filter((row: any) => row.text.startsWith('Link'))).toHaveLength(2);
});

test('a long mangled name is not taken for a secret and ld\'s suggestion is passed on', () => {
	const name = '_theFunctionWithAVeryLongNameThatNobodyEverImplemented';
	expect(messages(`Undefined symbols for architecture arm64:\n  "${name}", referenced from:\n      _main in main.o\n     (maybe you meant: _theFunction)\nld: symbol(s) not found for architecture arm64`))
		.toEqual([`error: Undefined symbol: ${name.slice(1)}, used by main in main.o. Did you mean theFunction?`]);
});

test('a duplicate symbol names its files without their folders', () => {
	expect(messages(`duplicate symbol '_twice' in:\n    /Users/someone/dd/d1.o\n    /Users/someone/dd/libKit.a[2](d2.o)\nduplicate symbol '_again' in:\n    /Users/someone/dd/d1.o\n    /Users/someone/dd/d2.o\nld: 2 duplicate symbols\n${FAILED}`)).toEqual([
		'error: Duplicate symbol: twice, defined in d1.o and d2.o of libKit.a. Keep one definition or make the others private.',
		'error: Duplicate symbol: again, defined in d1.o and d2.o. Keep one definition or make the others private.',
	]);
});

test('a missing library or framework is an error in the old and the new wording', () => {
	const lines = ["ld: library 'nope' not found", "ld: framework 'Nope' not found", 'ld: library not found for -lold', 'ld: framework not found Old'];
	expect(messages([LD, ...lines, FAILED].join('\n')).map(message => /cannot find the (\w+ \w+)\./.exec(message)?.[1]))
		.toEqual(['library nope', 'framework Nope', 'library old', 'framework Old']);
});

test('warnings behind the project prefix are read, and the summary stands only when ld said nothing better', () => {
	expect(messages("/w/JourneyApp.xcodeproj: JourneyApp: ld: warning: Could not find or use auto-linked framework 'UIUtilities': framework 'UIUtilities' not found"))
		.toEqual(["warning: Could not find or use auto-linked framework 'UIUtilities': framework 'UIUtilities' not found"]);
	expect(messages([LD, FAILED].join('\n'))).toEqual(['error: The linker failed without naming a symbol. The Xcode output has its reason.']);
	expect(messages([LD, "ld: building for 'iOS-simulator', but linking in object file (/Users/someone/a.o) built for 'iOS'", FAILED].join('\n')))
		.toEqual(["error: building for 'iOS-simulator', but linking in object file ([Path]"]);
});

test('an indented line outside a block and a step after one are left to the report', () => {
	const log = read(`      _main in main.o\nUndefined symbols for architecture arm64:\n  "_a", referenced from:\n      _b in b.o\n${LD}`);
	expect(log.rows.map((row: any) => row.severity ?? row.text)).toEqual(['error', 'Link JourneyApp.debug.dylib']);
});

test('a line of stderr inside a block does not lose the symbols after it', () => {
	const text = undefinedBlock('arm64').split('\n');
	text.splice(3, 0, '2026-12-22 10:00:00.000 xcodebuild[1:2] Something else');
	text.splice(5, 0, 'warning: another task');
	expect(messages(text.join('\n')).map(message => message.split(',')[0]).sort()).toEqual([
		'error: Undefined class: Gone', 'error: Undefined symbol: Foo.bar() -> Swift.Int', 'error: Undefined symbol: missing_c', 'warning: another task',
	]);
});

test('a symbol with other users on another architecture is still one issue', () => {
	const block = (arch: string, uses: string[]) => `Undefined symbols for architecture ${arch}:\n  "_g", referenced from:\n${uses.map(use => `      ${use} in a.o`).join('\n')}\nld: symbol(s) not found for architecture ${arch}`;
	expect(messages([LD, block('x86_64', ['_m', '_sse']), LD, block('arm64', ['_m'])].join('\n'))).toHaveLength(1);
});

test('an error ld calls one needs no summary', () => {
	expect(messages([LD, 'ld: error: something bad', FAILED].join('\n'))).toEqual(['error: something bad']);
});

test('readable keeps C++ names and strips what the C compiler adds', () => {
	expect(['_main', '__ZN3foo3barEi', '_OBJC_CLASS_$_Tally', 'Kit.a.getter : Swift.Int'].map(symbol => readable(symbol).name)).toEqual(['main', '__ZN3foo3barEi', 'Tally', 'Kit.a.getter : Swift.Int']);
});
