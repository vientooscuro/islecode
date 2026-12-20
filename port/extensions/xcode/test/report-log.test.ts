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

test('tool, asset catalog and destination diagnostics survive the xcodebuild prefixes', () => {
	const log = createLog({ roots: ['/w'], cwd: '/w', project: 'Demo' });
	log.append('swift-frontend: error: failed to build module');
	log.append("/w/Assets.xcassets: error: missing app icon (in target 'App' from project 'App')");
	log.append('--- xcodebuild: WARNING: Using the first of multiple matching destinations:');
	expect([...log.issues.values()]).toMatchObject([
		{ severity: 'error', message: 'failed to build module' },
		{ severity: 'error', message: 'missing app icon', project: 'App', target: 'App' },
		{ severity: 'warning', message: 'Using the first of multiple matching destinations:' },
	]);
	expect(JSON.stringify(log.rows)).not.toContain('/w/');
});

test('a warning flood cannot hide the final error or exhaust the next attempt', () => {
	const log = createLog({ roots: ['/w'], cwd: '/w', project: 'Demo' });
	for (let attempt = 1; attempt <= 8; attempt++) {
		if (attempt > 1) log.retry();
		for (let i = 0; i < 510; i++) log.append(`warning: warning number ${i}`);
		log.append(`/w/A.swift:2:3: error: failure ${attempt}`);
		expect(log.rows.at(-1).severity).toBe('error');
		expect(log.issues.size).toBe(501);
		expect(log.sources.get(log.rows.at(-1).id)?.line).toBe(2);
	}
	expect(log.rows.length).toBeLessThan(8 * 500);
	expect(log.rows.every((row: any) => log.groups[row.group])).toBe(true);
	expect(log.rows.some((row: any) => row.text === 'failure 7')).toBe(true);
	expect(log.truncated).toBe(true);
});

test('a failed XCTest case contributes one timed error to the report and the navigator', () => {
	const log = createLog({ roots: ['/w'], cwd: '/w', project: 'Demo' });
	log.append("Test Case '-[KitTests testA]' failed (0.01 seconds)");
	expect(log.rows).toMatchObject([{ severity: 'error', status: 'failed', seconds: .01 }]);
	expect([...log.issues.values()]).toMatchObject([{ severity: 'error', message: expect.stringContaining('testA') }]);
});

test('Xcode step names identify the actual build products, auxiliary files and Swift batches', () => {
	const log = createLog({ roots: ['/w'], cwd: '/w', project: 'RouteKit' });
	const build = '/Users/example/Library/Developer/Xcode/DerivedData/RouteKit-hidden/Build';
	const steps = [
		'CreateBuildDirectory ' + build + '/Products/Debug-iphonesimulator',
		'CreateBuildDirectory ' + build + '/Intermediates.noindex/SwiftExplicitPrecompiledModules',
		'WriteAuxiliaryFile ' + build + '/RouteKit.build/RouteKit-all-non-framework-target-headers.hmap',
		'WriteAuxiliaryFile ' + build + '/RouteKit.build/Objects-normal/arm64/RouteKit.SwiftFileList',
		'WriteAuxiliaryFile ' + build + '/RouteKit.build/RouteKit.DependencyStaticMetadataFileList',
		'WriteAuxiliaryFile ' + build + '/RouteKit.build/RouteKit_const_extract_protocols.json',
		'SwiftDriver RouteKit normal arm64 com.apple.xcode.tools.swift.compiler',
		'SwiftDriver\\ Compilation\\ Requirements RouteKit normal arm64 com.apple.xcode.tools.swift.compiler',
		'SwiftCompile normal arm64 Compiling\\ Start.swift,\\ End.swift /w/Start.swift /w/End.swift',
		'SwiftEmitModule normal arm64 Emitting\\ module\\ for\\ RouteKit',
		'CompileC ' + build + '/Bridge.o /w/Shared\\ Bridge.m normal arm64 objective-c',
		'CompileAssetCatalogVariant thinned ' + build + '/RouteKit.app /w/UI/Assets.xcassets',
		'CodeSign ' + build + '/Products/Debug/RouteKit.app',
	];
	for (const line of steps) log.append(line + " (in target 'RouteKit' from project 'RouteKit')");
	expect(log.rows.map((row: any) => [row.kind, row.text])).toEqual([
		['folder', 'Create Build Directory Debug-iphonesimulator'],
		['folder', 'Create Build Directory SwiftExplicitPrecompiledModules'],
		['file', 'Write Auxiliary File RouteKit-all-non-framework-target-headers.hmap'],
		['file', 'Write Auxiliary File RouteKit.SwiftFileList'],
		['file', 'Write Auxiliary File RouteKit.DependencyStaticMetadataFileList'],
		['file', 'Write Auxiliary File RouteKit_const_extract_protocols.json'],
		['module', 'Plan Swift Compilation RouteKit'],
		['module', 'Prepare Swift Module RouteKit'],
		['compile', 'Compile Swift Start.swift, End.swift'],
		['module', 'Emit Swift Module RouteKit'],
		['compile', 'Compile Shared Bridge.m'],
		['assets', 'Compile Asset Catalog Assets.xcassets'],
		['sign', 'Sign RouteKit.app'],
	]);
	expect(log.sources.size).toBe(0);
	expect(JSON.stringify(log.rows)).not.toMatch(/example|hidden|\/w|\/Users|arm64|com\.apple/);
});

test('step details omit sensitive leaves, command options, user homes and device identifiers', () => {
	const log = createLog({ roots: ['/w'], cwd: '/w', project: 'App' });
	for (const line of [
		'CreateBuildDirectory /Users/hidden',
		'CreateBuildDirectory /w/Build/Products/00000000-0000000000000000',
		'WriteAuxiliaryFile /w/Build/Secrets-hidden.plist',
		'WriteAuxiliaryFile /w/Build/AuthKey_hidden.p8',
		'WriteAuxiliaryFile /w/Build/hidden.keychain',
		'SwiftCompile normal arm64 -Xfrontend /w/hidden.swift',
		'SwiftDriver -Dhidden normal arm64',
		'CodeSign /w/Build/hidden.mobileprovision',
		'Ld /w/Build/App normal -o /w/hidden',
	]) log.append(line);
	expect(log.rows).toHaveLength(9);
	expect(JSON.stringify(log.rows)).not.toMatch(/hidden|00000000|\/Users|\/w|Xfrontend|mobileprovision/);
	expect(log.rows.at(-1).text).toBe('Link App');
});
