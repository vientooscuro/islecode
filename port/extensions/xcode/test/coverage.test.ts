import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const c = require('../lib/coverage');
const fixture = (name: string) => readFileSync(`${import.meta.dir}/fixtures/${name}`, 'utf8');

test('arguments', () => {
	expect(c.reportArgs('/t/r.xcresult')).toEqual(['xccov', 'view', '--report', '--json', '/t/r.xcresult']);
	expect(c.fileArgs('/t/r.xcresult', '/p/A.swift')).toEqual(['xccov', 'view', '--archive', '--json', '--file', '/p/A.swift', '/t/r.xcresult']);
});

test('report: files of the app, not of the test bundle', () => {
	expect(c.parseReport(fixture('xccov-report.json'))).toEqual([{ path: '/work/Probe/App/App.swift', name: 'App.swift', target: 'Probe.app', covered: 11, total: 14 }]);
});

test('report: test bundles on request', () => {
	const files = c.parseReport(fixture('xccov-report.json'), { includeTests: true });
	expect(files.map((f: any) => f.name)).toEqual(['App.swift', 'GreeterTests.swift']);
});

test('report: a file in two targets is listed once', () => {
	const report = { targets: [
		{ name: 'A.app', files: [{ path: '/p/X.swift', name: 'X.swift', coveredLines: 1, executableLines: 4 }] },
		{ name: 'B.framework', files: [{ path: '/p/X.swift', name: 'X.swift', coveredLines: 3, executableLines: 4 }] },
	] };
	expect(c.parseReport(JSON.stringify(report)).map((f: any) => [f.covered, f.total])).toEqual([[3, 4]]);
});

test('per-file lines: executable lines with counts', () => {
	const lines = c.parseFileLines(fixture('xccov-file-app.json'));
	expect(lines.slice(0, 4)).toEqual([{ line: 5, count: 1 }, { line: 6, count: 1 }, { line: 7, count: 1 }, { line: 11, count: 1 }]);
	expect(lines.filter((l: any) => l.count === 0).map((l: any) => l.line)).toEqual([22, 23, 24]);
	expect(lines.find((l: any) => l.line === 15).count).toBe(7);
});

test('garbage is an error', () => {
	expect(() => c.parseReport('nope')).toThrow(/xccov/);
	expect(() => c.parseFileLines('nope')).toThrow(/xccov/);
});
