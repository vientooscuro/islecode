import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const x = require('../lib/xctest-debug');
const fixture = (name: string) => readFileSync(`${import.meta.dir}/fixtures/${name}`, 'utf8');

test('an app-hosted test bundle names the host process to wait for', () => {
	expect(x.chooseHost(fixture('xctestrun-apphosted.json'), '/dd/Build/Products')).toEqual({ process: 'JourneyApp', program: '/dd/Build/Products/Debug-iphonesimulator/JourneyApp.app/JourneyApp' });
});

test('UI tests and hostless bundles are named as unsupported, not guessed', () => {
	const mixed = x.chooseHost(fixture('xctestrun-with-ui.json'), '/dd/Build/Products');
	expect(mixed.process).toBe('JourneyApp');
	const onlyUi = JSON.parse(fixture('xctestrun-with-ui.json'));
	delete onlyUi.JourneyAppTests;
	expect(x.chooseHost(JSON.stringify(onlyUi), '/p')).toEqual({ error: expect.stringMatching(/UI test/) });
	const hostless = JSON.stringify({ T: { IsAppHostedTestBundle: false, BlueprintName: 'T' } });
	expect(x.chooseHost(hostless, '/p')).toEqual({ error: expect.stringMatching(/no test host/) });
	expect(x.chooseHost('nope', '/p')).toEqual({ error: expect.stringMatching(/xctestrun/) });
});

test('test plans (format 2) are read too', () => {
	const plan = JSON.stringify({ __xctestrun_metadata__: { FormatVersion: 2 }, TestConfigurations: [{ TestTargets: [{ IsAppHostedTestBundle: true, TestHostPath: '__TESTROOT__/Debug-iphonesimulator/A.app', ProcessNamesForCrashReportCollection: ['A'] }] }] });
	expect(x.chooseHost(plan, '/p')).toEqual({ process: 'A', program: '/p/Debug-iphonesimulator/A.app/A' });
});

test('the newest xctestrun of the scheme is the one to use', () => {
	const files = [{ name: 'Other_iphonesimulator27.3-arm64.xctestrun', mtime: 9 }, { name: 'App_iphonesimulator27.3-arm64.xctestrun', mtime: 1 }, { name: 'App_Plan_iphonesimulator27.3-arm64.xctestrun', mtime: 5 }, { name: 'App.txt', mtime: 99 }];
	expect(x.pickXctestrun(files, 'App')).toBe('App_Plan_iphonesimulator27.3-arm64.xctestrun');
	expect(x.pickXctestrun([], 'App')).toBeUndefined();
});

test('the test run starts from a built-for-testing run, and attaches by waiting for the host', () => {
	expect(x.withoutBuilding(['-scheme', 'S', 'test'])).toEqual(['-scheme', 'S', 'test-without-building']);
	expect(x.attachConfig({ name: 'T', program: '/h/A.app/A', adapterPath: '/x/lldb-dap', cwd: '/w', sourceMap: [['/a', '/b']] })).toEqual({ type: 'lldb-dap', request: 'attach', name: 'T', program: '/h/A.app/A', waitFor: true, debugAdapterExecutable: '/x/lldb-dap', cwd: '/w', sourceMap: [['/a', '/b']] });
	expect('sourceMap' in x.attachConfig({ name: 'T', program: '/p', cwd: '/w', sourceMap: [] })).toBe(false);
});
