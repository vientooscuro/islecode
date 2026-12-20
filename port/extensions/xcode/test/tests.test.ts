import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const t = require('../lib/tests');
const fixture = (name: string) => readFileSync(`${import.meta.dir}/fixtures/${name}`, 'utf8');
const selection = { container: { kind: 'project', path: '/p/Probe.xcodeproj' }, scheme: 'Probe', configuration: 'Debug', destination: { id: 'U', type: 'iOSSimulator' } };

test('enumeration arguments ask for hierarchical JSON in a file', () => {
	expect(t.enumerateArgs({ ...selection, output: '/t/e.json' })).toEqual([
		'-project', '/p/Probe.xcodeproj', '-scheme', 'Probe', '-configuration', 'Debug', '-destination', 'id=U',
		'test-without-building', '-enumerate-tests', '-test-enumeration-style', 'hierarchical', '-test-enumeration-format', 'json', '-test-enumeration-output-path', '/t/e.json',
	]);
	expect(t.enumerateArgs({ ...selection, output: '/t/e.json', testPlan: 'Plan', derivedDataPath: '/dd' })).toContain('-testPlan');
});

test('parses the enumeration into targets, classes and tests', () => {
	const result = t.parseEnumeration(fixture('enumerate-tests.json'));
	expect(result.errors).toEqual([]);
	expect(result.targets).toEqual([{ name: 'ProbeTests', classes: [
		{ name: 'GreeterTests', tests: [{ name: 'testEmptyName()', disabled: false }, { name: 'testFailing()', disabled: false }, { name: 'testGreeting()', disabled: false }] },
		{ name: 'SwiftTestingSuite', tests: [{ name: 'greetsParameterized(name:)', disabled: false }, { name: 'greetsWithName()', disabled: false }] },
	] }]);
});

test('a test plan marks skipped tests as disabled', () => {
	const result = t.parseEnumeration(fixture('enumerate-tests-plan.json'));
	expect(result.targets[0].classes[0].tests.find((x: any) => x.name === 'testFailing()').disabled).toBe(true);
});

test('an unbuilt scheme reports errors and no tests, though xcodebuild exits 0', () => {
	const result = t.parseEnumeration(fixture('enumerate-tests-unbuilt.json'));
	expect(result.errors[0]).toMatch(/no file found/);
	expect(result.targets[0].classes).toEqual([]);
});

test('flatten gives ids that -only-testing accepts', () => {
	const items = t.flatten(t.parseEnumeration(fixture('enumerate-tests.json')));
	expect(items.map((i: any) => i.id)).toEqual([
		'ProbeTests', 'ProbeTests/GreeterTests', 'ProbeTests/GreeterTests/testEmptyName()', 'ProbeTests/GreeterTests/testFailing()', 'ProbeTests/GreeterTests/testGreeting()',
		'ProbeTests/SwiftTestingSuite', 'ProbeTests/SwiftTestingSuite/greetsParameterized(name:)', 'ProbeTests/SwiftTestingSuite/greetsWithName()',
	]);
	expect(items[2]).toEqual({ id: 'ProbeTests/GreeterTests/testEmptyName()', label: 'testEmptyName()', kind: 'test', parent: 'ProbeTests/GreeterTests', disabled: false });
});

test('only-testing drops children of an included parent and keeps names as data', () => {
	expect(t.onlyTestingArgs(['A', 'A/B', 'A/B/c()', 'D/E/f(x:)'])).toEqual(['-only-testing:A', '-only-testing:D/E/f(x:)']);
	expect(t.onlyTestingArgs([])).toEqual([]);
});

test('test arguments: result bundle, plan, coverage, selection', () => {
	const args = t.testArgs({ ...selection, resultBundlePath: '/t/r.xcresult', testPlan: 'Plan', coverage: true, only: ['ProbeTests/GreeterTests'], derivedDataPath: '/dd' });
	expect(args).toEqual([
		'-project', '/p/Probe.xcodeproj', '-scheme', 'Probe', '-configuration', 'Debug', '-destination', 'id=U',
		'-derivedDataPath', '/dd', '-resultBundlePath', '/t/r.xcresult', '-testPlan', 'Plan', '-enableCodeCoverage', 'YES',
		'-only-testing:ProbeTests/GreeterTests', 'test',
	]);
	expect(t.testArgs({ ...selection, resultBundlePath: '/r', only: [] }).at(-1)).toBe('test');
	expect(t.testArgs({ ...selection, resultBundlePath: '/r', only: [] })).not.toContain('-enableCodeCoverage');
});

test('results of a run: passes, failure with file and line, parameterized arguments', () => {
	const results = t.parseResults(fixture('xcresult-tests.json'));
	const byId = Object.fromEntries(results.map((r: any) => [r.id, r]));
	expect(Object.keys(byId)).toEqual([
		'ProbeTests/GreeterTests/testEmptyName()', 'ProbeTests/GreeterTests/testFailing()', 'ProbeTests/GreeterTests/testGreeting()',
		'ProbeTests/SwiftTestingSuite/greetsWithName()', 'ProbeTests/SwiftTestingSuite/greetsParameterized(name:)',
	]);
	expect(byId['ProbeTests/GreeterTests/testGreeting()']).toMatchObject({ result: 'passed', messages: [] });
	expect(byId['ProbeTests/GreeterTests/testFailing()']).toMatchObject({
		result: 'failed',
		messages: [{ text: 'XCTAssertEqual failed: ("Hello, a") is not equal to ("Bye, a")', file: '/work/Probe/Tests/GreeterTests.swift', line: 15 }],
	});
	expect(byId['ProbeTests/GreeterTests/testFailing()'].duration).toBeCloseTo(0.2549, 3);
	expect(byId['ProbeTests/SwiftTestingSuite/greetsParameterized(name:)'].arguments).toEqual([
		{ name: '"a"', result: 'passed', duration: expect.any(Number) },
		{ name: '"b"', result: 'passed', duration: expect.any(Number) },
	]);
});

test('result words map to run states', () => {
	expect(t.normalizeResult('Passed')).toBe('passed');
	expect(t.normalizeResult('Failed')).toBe('failed');
	expect(t.normalizeResult('Skipped')).toBe('skipped');
	expect(t.normalizeResult('Expected Failure')).toBe('passed');
	expect(t.normalizeResult('unknown')).toBe('errored');
});

test('garbage output is an error, not a crash', () => {
	expect(() => t.parseResults('not json')).toThrow(/xcresulttool/);
	expect(() => t.parseEnumeration('not json')).toThrow(/enumeration/);
});

test('an equality failure becomes a diff', () => {
	expect(t.splitEqualFailure('XCTAssertEqual failed: ("Hello, a") is not equal to ("Bye, a")')).toEqual({ actual: 'Hello, a', expected: 'Bye, a' });
	expect(t.splitEqualFailure('XCTAssertEqual failed: (1) is not equal to (2)')).toEqual({ actual: '1', expected: '2' });
	expect(t.splitEqualFailure('XCTAssertTrue failed')).toBeUndefined();
});

test('arguments of the result tool', () => {
	expect(t.resultArgs('/t/r.xcresult')).toEqual(['xcresulttool', 'get', 'test-results', 'tests', '--path', '/t/r.xcresult', '--compact']);
});

test('locates classes and test functions in sources', () => {
	const sources = [
		{ path: '/p/Tests/A.swift', text: 'import XCTest\n\nfinal class GreeterTests: XCTestCase {\n    func testGreeting() {}\n    func testOther() {}\n}\n' },
		{ path: '/p/Tests/B.swift', text: 'import Testing\n@Suite struct SwiftTestingSuite {\n    @Test func greetsWithName() {}\n    @Test(arguments: [1]) func greetsParameterized(name: String) {}\n}\n' },
	];
	const found = t.locate(sources, ['ProbeTests/GreeterTests', 'ProbeTests/GreeterTests/testOther()', 'ProbeTests/SwiftTestingSuite/greetsParameterized(name:)', 'ProbeTests/Missing']);
	expect(found['ProbeTests/GreeterTests']).toEqual({ path: '/p/Tests/A.swift', line: 3 });
	expect(found['ProbeTests/GreeterTests/testOther()']).toEqual({ path: '/p/Tests/A.swift', line: 5 });
	expect(found['ProbeTests/SwiftTestingSuite/greetsParameterized(name:)']).toEqual({ path: '/p/Tests/B.swift', line: 4 });
	expect(found['ProbeTests/Missing']).toBeUndefined();
});

test('test plans of a scheme', () => {
	expect(t.parseTestPlans(fixture('xcodebuild-showtestplans.json'))).toEqual(['Probe']);
	expect(t.parseTestPlans('{}')).toEqual([]);
	expect(t.parseTestPlans('not json')).toEqual([]);
	expect(t.showTestPlansArgs(selection)).toEqual(['-project', '/p/Probe.xcodeproj', '-scheme', 'Probe', '-showTestPlans', '-json']);
});

test('the test navigator keeps nested Swift suites, global tests and their declarations', () => {
	const global = { kind: 'test', name: 'noSuite()' };
	const inner = { kind: 'class', name: 'Inner', children: [{ kind: 'test', name: 'check(value:)' }] };
	const target = { name: 'Tests', children: [{ kind: 'class', name: 'Outer', disabled: true, children: [inner] }, global] };
	const items = t.flatten(t.parseEnumeration(JSON.stringify({ values: [{ children: [target] }] })));
	expect(items.map((item: any) => [item.id, item.kind, item.disabled])).toEqual([
		['Tests', 'target', false],
		['Tests/Outer', 'class', true],
		['Tests/Outer/Inner', 'class', true],
		['Tests/Outer/Inner/check(value:)', 'test', true],
		['Tests/noSuite()', 'test', false],
	]);
	const text = 'import Testing\n@Suite struct Outer {\n  @Suite struct Inner {\n    @Test func check(value: String) {}\n  }\n}\n@Test func noSuite() {}\n';
	const found = t.locate([{ path: '/p/Tests.swift', text }], items.map((item: any) => item.id));
	expect(found['Tests/Outer/Inner'].line).toBe(3);
	expect(found['Tests/Outer/Inner/check(value:)'].line).toBe(4);
	expect(found['Tests/noSuite()'].line).toBe(7);
});

test('the test navigator surfaces a failed parameter’s source in the test and argument', () => {
	const fixtureResult = JSON.parse(fixture('xcresult-tests.json'));
	const test = fixtureResult.testNodes[0].children[0].children[1].children[1];
	test.result = test.children[0].result = 'Failed';
	test.children[0].children = [{ nodeType: 'Failure Message', name: 'Check failed', sourceLocation: { filePath: '/p/Test.swift', lineNumber: 11 } }];
	const result = t.parseResults(JSON.stringify(fixtureResult)).at(-1);
	const failure = { text: 'Check failed', file: '/p/Test.swift', line: 11 };
	expect(result.messages).toEqual([failure]);
	expect(result.arguments[0].messages).toEqual([failure]);
});

test('the test navigator opens a repeated test name in the correct suite or Swift extension', () => {
	const text = [
		'import Testing',
		'// @Test func check() {}',
		'@Suite struct Left {',
		'  @Suite struct Nested {',
		'    @Test func check() {}',
		'  }',
		'}',
		'@Suite struct Right {',
		'  @Suite struct Nested { let title = "}" }',
		'}',
		'extension Right.Nested {',
		'  @Test func check() {}',
		'}',
		'@Test func check() {}',
	].join('\n');
	const ids = ['Tests/Left/Nested/check()', 'Tests/Right/Nested', 'Tests/Right/Nested/check()', 'Tests/check()'];
	const locations = t.locate([{ path: '/p/Tests.swift', text }], ids);
	expect(ids.map(id => locations[id]?.line)).toEqual([5, 9, 12, 14]);
});

test('the test navigator distinguishes a suite from its namesake target in xcresult', () => {
	const data = JSON.parse(fixture('xcresult-tests.json'));
	const bundle = data.testNodes[0].children[0];
	bundle.name = 'GreeterTests';
	const failed = bundle.children[0].children[1];
	const expected = 'GreeterTests/GreeterTests/testFailing()';
	for (const identifier of ['GreeterTests/testFailing()', expected]) {
		failed.nodeIdentifier = identifier;
		const result = t.parseResults(JSON.stringify(data)).find((entry: any) => entry.result === 'failed');
		expect(result.id).toBe(expected);
		expect(result.messages[0].line).toBe(15);
	}
});

test('the test navigator locates Swift overloads by argument labels', () => {
	const text = [
		'import Testing',
		'@Suite struct Tests {',
		'  @Test func check(name: String) {}',
		'  @Test func check(value: Int) {}',
		'  @Test func check(_ value: Int, named name: String) {}',
		'}',
	].join('\n');
	const ids = ['App/Tests/check(value:)', 'App/Tests/check(name:)', 'App/Tests/check(_:named:)'];
	const locations = t.locate([{ path: '/p/Tests.swift', text }], ids);
	expect(ids.map(id => locations[id]?.line)).toEqual([4, 3, 5]);
});
