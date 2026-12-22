import { expect, test } from 'bun:test';

const { Extractor, lineReader, cleanLine } = require('../lib/extract');

/** A synthetic job log: every line with the runner's timestamp. */
const stamp = (line: string, second = 10) => `2026-01-02T03:04:${second}.1234567Z ${line}`;

function extract(log: string, step?: object) {
	const extractor = new Extractor(step);
	for (const line of log.split('\n')) extractor.push(stamp(line));
	return extractor.result();
}
const rows = (log: string) => extract(log).causes.map((cause: any) => [cause.kind, cause.message, cause.file, cause.line]);

test('rustc and clippy diagnostics take their place from the arrow, and warnings and the summary are left out', () => {
	expect(rows(`   Compiling widgets v0.1.0
warning: unused import
 --> src/other.rs:1:1
error[E0308]: mismatched types
  --> src/main.rs:4:18
   |
error: this \`if\` can be collapsed
  --> src/lib.rs:10:5
error: could not compile \`widgets\` due to 2 previous errors`)).toEqual([
		['compile', 'mismatched types', 'src/main.rs', 4],
		['compile', 'this `if` can be collapsed', 'src/lib.rs', 10],
	]);
});

test('a panic of cargo test names the test, in the new and the old form', () => {
	expect(rows(`thread 'tests::adds' (4242) panicked at src/lib.rs:12:9:
assertion \`left == right\` failed
  left: 1
thread 'tests::old' panicked at 'boom', src/old.rs:3:5`)).toEqual([
		['test', 'tests::adds: assertion `left == right` failed', 'src/lib.rs', 12],
		['test', 'tests::old: boom', 'src/old.rs', 3],
	]);
});

test('tsc, gcc, clang, swiftc, javac, Maven and kotlinc', () => {
	expect(rows(`src/a.ts(12,5): error TS2322: Type 'x' is not assignable.
src/b.ts:3:1 - error TS1005: ';' expected.
src/c.c:7:3: error: use of undeclared identifier 'x'
Sources/App/View.swift:8:12: fatal error: cannot find 'y' in scope
/home/runner/work/widgets/widgets/src/Foo.java:9: error: cannot find symbol`).map((row: any) => row.slice(2))).toEqual([
		['src/a.ts', 12],
		['src/b.ts', 3],
		['src/c.c', 7],
		['Sources/App/View.swift', 8],
		['/home/runner/work/widgets/widgets/src/Foo.java', 9],
	]);
	expect(rows(`[ERROR] /home/runner/work/w/w/src/Bar.java:[12,5] ';' expected
e: file:///home/runner/work/w/w/src/A.kt:4:2 Unresolved reference: z
e: /home/runner/work/w/w/src/B.kt: (6, 1): Expecting a declaration`).map((row: any) => [row[1], row[3]])).toEqual([["';' expected", 12], ['Unresolved reference: z', 4], ['Expecting a declaration', 6]]);
});

test('eslint, ruff and golangci-lint are linters', () => {
	expect(rows(`/home/runner/work/w/w/src/index.js
  3:10  error  'a' is defined but never used  no-unused-vars
  4:1   warning  Unexpected console  no-console
F401 [*] \`os\` imported but unused
 --> app/main.py:1:8
app/util.py:2:1: E302 expected 2 blank lines
pkg/a.go:5:2: ineffectual assignment to err (ineffassign)`)).toEqual([
		['lint', "'a' is defined but never used (no-unused-vars)", '/home/runner/work/w/w/src/index.js', 3],
		['lint', 'F401 `os` imported but unused', 'app/main.py', 1],
		['lint', 'E302 expected 2 blank lines', 'app/util.py', 2],
		['lint', 'ineffectual assignment to err (ineffassign)', 'pkg/a.go', 5],
	]);
});

test('go build, go test with and without -v, and a go panic', () => {
	expect(rows(`# example.com/w
./main.go:4:2: undefined: foo
--- FAIL: TestAdd (0.00s)
    add_test.go:9: got 3, want 4
=== RUN   TestSub
    sub_test.go:5: got 0, want 1
--- FAIL: TestSub (0.00s)`)).toEqual([
		['compile', 'undefined: foo', './main.go', 4],
		['test', 'TestAdd: got 3, want 4', 'add_test.go', 9],
		['test', 'TestSub: got 0, want 1', 'sub_test.go', 5],
	]);
	expect(rows(`panic: runtime error: index out of range
goroutine 1 [running]:
	/usr/local/go/src/testing/testing.go:100 +0x1
	/home/runner/work/w/w/pkg/a.go:22 +0x1d`)).toEqual([['test', 'panic: runtime error: index out of range', '/home/runner/work/w/w/pkg/a.go', 22]]);
});

test('pytest, jest and vitest', () => {
	expect(rows(`    def test_add():
>       assert add(1, 1) == 3
E       assert 2 == 3
tests/test_math.py:7: AssertionError
FAILED tests/test_math.py::test_add - assert 2 == 3`)).toEqual([['test', 'test_add: assert 2 == 3', 'tests/test_math.py', 7]]);
	expect(rows(`  ● math › adds

    expect(received).toBe(expected)

      at Object.<anonymous> (node_modules/x/index.js:1:1)
      at Object.<anonymous> (src/math.test.ts:5:19)`)).toEqual([['test', 'math › adds: expect(received).toBe(expected)', 'src/math.test.ts', 5]]);
	expect(rows(` FAIL  src/sum.test.ts > sum > adds
AssertionError: expected 3 to be 4
 ❯ src/sum.test.ts:6:21`)).toEqual([['test', 'sum > adds: AssertionError: expected 3 to be 4', 'src/sum.test.ts', 6]]);
});

test('XCTest, Swift Testing, Gradle and Surefire', () => {
	expect(rows(`/Users/runner/work/w/w/Tests/ATests.swift:14: error: -[ATests testSum] : XCTAssertEqual failed: ("1") is not equal to ("2")
✘ Test adds() recorded an issue at BTests.swift:9:5: Expectation failed: 1 == 2
CalcTest > adds() FAILED
    org.opentest4j.AssertionFailedError: expected: <4> but was: <3> at CalcTest.java:12
[ERROR]   com.example.MathTest.subtracts:31 expected:<0> but was:<1>`).map((row: any) => [row[0], row[2].split('/').at(-1), row[3]])).toEqual([
		['test', 'ATests.swift', 14],
		['test', 'BTests.swift', 9],
		['test', 'CalcTest.java', 12],
		['test', 'MathTest.java', 31],
	]);
});

test('only the failed step counts: the echoed script, earlier steps and the post steps are not read', () => {
	const log = `##[group]Run echo "error: setup"
echo "error: setup"
##[endgroup]
src/early.c:1:1: error: tolerated
##[group]Run make
make
src/inner.c:1:1: error: in the script echo
##[endgroup]
src/real.c:2:1: error: real
##[error]Process completed with exit code 2.
##[group]Run upload
##[endgroup]
src/late.c:3:1: error: later`;
	const result = extract(log);
	expect(result.causes.map((cause: any) => cause.file)).toEqual(['src/real.c']);
	expect(result.exitCode).toBe(2);
});

test('lines outside the failed step times are skipped', () => {
	const extractor = new Extractor({ startedAt: Date.parse('2026-01-02T03:04:20Z'), completedAt: Date.parse('2026-01-02T03:04:30Z') });
	extractor.push(stamp('a.c:1:1: error: before', 10));
	extractor.push(stamp('a.c:2:1: error: during', 30));
	extractor.push(stamp('a.c:3:1: error: after', 40));
	expect(extractor.result().causes.map((cause: any) => cause.message)).toEqual(['during']);
});

test('without a known tool the last meaningful lines are the cause, noise left out', () => {
	const result = extract(`Preparing the release
Retrying (attempt 2 of 3)
Downloading assets
 45% [=====>      ]
upload failed: connection reset
done cleaning
##[group]Summary
##[endgroup]
##[error]Process completed with exit code 1.`);
	expect(result.causes).toEqual([{ kind: 'log', message: 'upload failed: connection reset', file: undefined, line: undefined, column: undefined }]);
	expect(result.tail).toEqual(['Preparing the release', 'upload failed: connection reset', 'done cleaning']);
});

test('an annotation is a cause only when no tool said more', () => {
	expect(rows('##[error]Version already exists')).toEqual([['annotation', 'Version already exists', undefined, undefined]]);
	expect(rows('a.c:1:1: error: x\n##[error]Version already exists').map((row: any) => row[1])).toEqual(['x']);
});

test('at most five causes, compile errors first, duplicates once', () => {
	const many = Array.from({ length: 9 }, (_, i) => `a.c:${i + 1}:1: error: e${i}`).join('\n');
	const result = extract(`--- FAIL: T (0s)\n    t_test.go:1: t\n${many}\n${many}`);
	expect([result.causes.length, result.total, result.causes[0].message]).toEqual([5, 10, 'e0']);
});

test('colors, controls, bidirectional marks and redrawn lines are stripped', () => {
	expect(cleanLine('2026-01-02T03:04:05.0000000Z \x1b[31;1merror\x1b[0m\x1b]8;;http://x\x07: \u202ebad\x00').text).toBe('error: bad');
	expect(cleanLine('10%\r50%\rdone\r').text).toBe('done');
});

test('the line reader cuts a line without an end and keeps the lines after it', () => {
	const lines: string[] = [];
	const reader = lineReader((line: string) => lines.push(line));
	reader.push(Buffer.from('a\nx'));
	for (let i = 0; i < 100; i++) reader.push('y'.repeat(1000));
	reader.push('\nb\nлог');
	reader.end();
	expect([lines.length, lines[0], lines[1].length, lines[2], lines[3]]).toEqual([4, 'a', 8000, 'b', 'лог']);
});

test('forms seen in real logs: a lint tool code, denied warnings, nextest, tstyche and a pytest import error', () => {
	expect(rows(`error[tool::some_lint]: too visible
  --> crates/a/src/lint.rs:126:5`)).toEqual([['compile', 'too visible', 'crates/a/src/lint.rs', 126]]);
	expect(rows(`warning: unused variable
 --> src/a.rs:2:3
error: warnings are denied by configuration`)).toEqual([['warning', 'unused variable', 'src/a.rs', 2]]);
	expect(rows(`     TIMEOUT [ 60.0s] widgets tests::hangs
error: test run failed`)).toEqual([['annotation', 'Test failed: widgets tests::hangs', undefined, undefined]]);
	expect(rows(`Error: Cannot find name 'Map'. ts(2583)

  12 | const a = new Map();

      at ./packages/a/__typetests__/a.test.ts:29:11`)).toEqual([['test', "Cannot find name 'Map'. ts(2583)", './packages/a/__typetests__/a.test.ts', 29]]);
	expect(rows(`ImportError while loading conftest '/home/runner/work/w/w/tests/conftest.py'.
tests/conftest.py:5: in <module>
    import nothing
E   ModuleNotFoundError: No module named 'nothing'
[ELIFECYCLE] Command failed with exit code 4.`)).toEqual([['test', "ModuleNotFoundError: No module named 'nothing'", 'tests/conftest.py', 5]]);
});
