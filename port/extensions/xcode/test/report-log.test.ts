import { expect, test } from 'bun:test';
const { createHistory } = require('../lib/report-history');
const { createLog } = require('../lib/report-log');

const workspace = () => ({ roots: ['/w'], container: { path: '/w/App.xcodeproj' } });
const history = () => createHistory({ workspace, changed() {} });
const build = { action: 'build', scheme: 'App' };

test('a report recognizes steps, target names, timings and compiler locations without retaining the tool transcript', () => {
	const log = createLog({ roots: ['/w'], cwd: '/w', project: 'App' });
	[
		'Command line invocation:', '    xcodebuild -scheme Demo -destination private-destination',
		'    export DATA=private-environment', 'random script output', '    /clang -DVALUE=private-argument',
		'Resolve Package Graph', 'SwiftCompile normal arm64 Compiling A.swift /w/Code/A.swift (in target \'Kit\' from project \'Demo\')',
		'\x1b[31m/w/Code/A.swift:12:6: error: unexpected identifier\x1b[0m',
		'Code/B.swift:5: warning: deprecated API (in target \'UI\' from project \'App\')',
		'Test Case \'-[UITests testStart]\' passed (0.023 seconds)',
		'Ld /w/Products/App.app/App normal (in target \'App\' from project \'App\')',
		'CompileC (2 tasks) | 0.45 seconds',
	].forEach(log.append);
	expect(log.groups.map((g: any) => g.target)).toEqual([undefined, 'Kit', 'UI', 'App']);
	expect(log.rows.map((row: any) => row.text)).toEqual([
		'Resolve Package Graph', 'Compile Swift A.swift', 'unexpected identifier', 'deprecated API',
		'Test -[UITests testStart]', 'Link App', 'Compile (2 tasks)',
	]);
	expect(log.rows[4]).toMatchObject({ status: 'passed', seconds: .023 });
	expect(log.rows[6].seconds).toBe(.45);
	expect(log.sources.get(3)).toEqual({ root: 0, relative: 'Code/A.swift', line: 12, column: 6 });
	expect(log.sources.get(4)).toMatchObject({ relative: 'Code/B.swift', column: 1 });
	expect(JSON.stringify(log)).not.toMatch(/private-|random script|\/w\/|xcodebuild/);
});

test('messages omit home paths, device identifiers, injected controls and sensitive assignments', async () => {
	const runs = history();
	const device = ['00000000', '0000000000000000'].join('-');
	const result = { code: 1, stderr: 'raw stderr' };
	const output: string[] = [];
	const returned = await runs.run({ ...build, destination: `Simulator ${device}`, configuration: 'Debug', args: ['hidden'] },
		{ env: { PRIVATE: 'hidden' }, onStderr: (line: string) => output.push(line) },
		async ({ onStderr }: any) => {
			onStderr('/w/Foo.swift:1:2: warning: HOME=/Users/example/private');
			onStderr('error: Authorization: Bearer hidden');
			onStderr('error: running xcodebuild -scheme hidden -destination hidden');
			onStderr('error: found /Users/Some Name/private/file');
			onStderr('error: failed at https://example.invalid/path?token=hidden');
			onStderr(`error: ${device} missing\u202e`);
			onStderr('/outside/Foo.swift:7:4: error: out of workspace');
			return result;
		});
	expect(returned).toBe(result);
	expect(output).toHaveLength(7);
	const [entry] = runs.entries;
	expect(entry.info).toMatchObject({ status: 'failed', project: 'App', configuration: 'Debug' });
	expect(entry.log.sources.size).toBe(1);
	expect(JSON.stringify(entry)).not.toMatch(/hidden|Some Name|private|\/Users|\/outside|00000000|\u202e|raw stderr/);
});

test('overlapping processes keep their own streams, issue maps, retries, cancellation and final status', async () => {
	const runs = history();
	const finish = Promise.withResolvers<any>();
	const controller = new AbortController();
	const first = runs.run(build, { signal: controller.signal }, async ({ onStderr }: any) => {
		onStderr('error: first');
		await finish.promise;
		onStderr('error: late');
		return { code: null, aborted: true };
	});
	const result = await runs.run({ action: 'test' }, {}, async ({ onStdout }: any, retry: () => void) => {
		onStdout('error: build database private-path database is locked');
		retry();
		onStdout('warning: second');
		return { code: 0 };
	});
	controller.abort();
	finish.resolve();
	await first;
	expect(result.code).toBe(0);
	const [latest, older] = runs.entries;
	expect(latest.info).toMatchObject({ action: 'Test', status: 'succeeded' });
	expect([...latest.log.issues.values()].map((i: any) => i.message)).toEqual(['second']);
	expect(latest.log.rows.map((r: any) => r.text)).toEqual(['The Build Database Is Locked', 'Retry After Build Database Lock', 'second']);
	expect(older.info.status).toBe('cancelled');
	expect(older.log.rows.map((r: any) => r.text)).toEqual(['first', 'late']);
});

test('SweetPad events deduplicate structured diagnostics and ignore stale callbacks', () => {
	const runs = history();
	const session = runs.start({ action: 'run', scheme: 'App' });
	session.line('[App] Compiling Main.swift');
	session.line("/w/Main.swift:2:9: error: missing (in target 'App' from project 'App')");
	session.diagnostic({ file: '/w/Main.swift', line: 2, column: 9, severity: 'error', message: "missing (in target 'App' from project 'App')" });
	session.diagnostic({ file: '/w/Main.swift', line: 2, column: 9, severity: 'error', message: 'missing' });
	session.finish({ code: 1 });
	session.line('error: stale');
	session.finish({ code: 0 });
	expect(runs.entries[0].info.status).toBe('failed');
	expect(runs.entries[0].log.issues.size).toBe(1);
	expect(runs.entries[0].log.rows.map((r: any) => r.text)).toEqual(['Compiling Main.swift', 'missing']);
});

test('delegated commands do not invent success and thrown exceptions are not stored', async () => {
	const runs = history();
	runs.start({ action: 'run' }).finish({});
	expect(runs.entries[0].info.status).toBe('delegated');
	const failure = new Error('hidden');
	await expect(runs.run({ action: 'clean' }, {}, () => { throw failure; })).rejects.toBe(failure);
	expect(runs.entries[0].info.status).toBe('failed');
	expect(JSON.stringify(runs.entries)).not.toContain('hidden');
});

test('history is bounded and long builds reserve room for trailing compiler errors', async () => {
	const runs = history();
	for (let index = 0; index < 24; index++) runs.start(build).finish({});
	await runs.run(build, {}, ({ onStdout }: any) => {
		for (let i = 0; i < 3000; i++) onStdout('SwiftCompile normal arm64 Code.swift');
		onStdout('error: final error');
		return { code: 65 };
	});
	expect(runs.entries).toHaveLength(20);
	const { log } = runs.entries[0];
	expect(log.truncated).toBe(true);
	expect(log.rows.length).toBeLessThan(3000);
	expect(log.rows.at(-1)).toMatchObject({ severity: 'error', text: 'final error' });
});
