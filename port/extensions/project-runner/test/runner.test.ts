import { expect, test } from 'bun:test';
import { disk, editor, settle } from './fake';

const { createRunner } = require('../lib/runner');
const { RunAdapter } = require('../lib/adapter');

const metadata = (bins: string[], defaultRun?: string) => JSON.stringify({
	packages: [{ name: 'app', manifest_path: '/w/Cargo.toml', default_run: defaultRun, targets: bins.map(name => ({ name, kind: ['bin'] })) }],
});
const artifacts = (bins: string[]) => bins.map(name => JSON.stringify({
	reason: 'compiler-artifact', target: { name, kind: ['bin'] }, executable: `/w/target/debug/${name}`, profile: { test: false },
	manifest_path: '/w/Cargo.toml', package_id: 'path+file:///x/app#0.1.0',
})).join('\n');

function fixture(files: Record<string, string> = { '/w/Cargo.toml': '' }, options: Parameters<typeof editor>[0] & { bins?: string[]; defaultRun?: string; replies?: Record<string, string>; platform?: string } = {}) {
	const host = editor(options);
	const fs = disk(files);
	const bins = options.bins ?? ['app'];
	const replies: Record<string, string> = {
		'cargo metadata': metadata(bins, options.defaultRun), 'cargo build': artifacts(bins), 'rustc --print': '/none\n',
		'/usr/bin/xcrun -f': '/x/lldb-dap\n', ...options.replies,
	};
	const runner = createRunner(host.vscode, host.context, {
		fs, platform: options.platform ?? 'darwin', which: async (command: string) => command,
		capture: async (command: string, args: string[]) => replies[`${command} ${args[0]}`] ?? '',
	});
	return { ...host, fs, runner };
}

/** A Run session of the given configuration, as the workbench drives it. */
async function session(f: ReturnType<typeof fixture>) {
	const configuration = await f.runner.resolve(undefined, { type: 'rscode-project', request: 'launch', name: 'Run Project', noDebug: true });
	const adapter = new RunAdapter(f.vscode, f.runner, { configuration });
	const messages: any[] = [];
	adapter.onDidSendMessage((message: any) => messages.push(message));
	let seq = 0;
	const request = (command: string, args?: unknown) => adapter.handleMessage({ type: 'request', seq: ++seq, command, arguments: args });
	const seen = () => messages.map(message => message.event ?? `${message.command}:${message.success}`);
	request('initialize');
	return { adapter, configuration, request, messages, seen };
}

test('build only builds, as a task of the build group', async () => {
	const f = fixture();
	expect(await f.runner.build()).toBe(true);
	expect(f.state.ran.map(ran => [ran.action, ran.line])).toEqual([['build', 'cargo build']]);
	expect(f.state.keys).toEqual([true, false]);
});

test('no kind launches anything on Build', async () => {
	const script = JSON.stringify({ scripts: { build: 'x', start: 'y', dev: 'z' } });
	const cases: Record<string, string>[] = [
		{ '/w/Cargo.toml': '' }, { '/w/Package.swift': '' }, { '/w/CMakeLists.txt': '' }, { '/w/Makefile': 'run:\n' }, { '/w/package.json': script },
		{ '/w/go.mod': '' }, { '/w/App.csproj': '' }, { '/w/build.gradle': 'application' }, { '/w/pom.xml': '' },
		{ '/w/pyproject.toml': '[build-system]\n', '/w/main.py': '' }, { '/w/build.zig': '' }, { '/w/pubspec.yaml': 'sdk: flutter', '/w/macos/a': '' },
	];
	for (const files of cases) {
		const f = fixture(files);
		expect(await f.runner.build(), Object.keys(files)[0]).toBe(true);
		expect(f.state.ran.every(ran => ran.action === 'build' && !/(^|\s)(run|start|dev|serve|bootRun|spring-boot:run|exec:java|runserver)(\s|$)/.test(ran.line.replace(/^npm run build$/, ''))), f.state.ran.map(ran => ran.line).join()).toBe(true);
	}
});

test('a second Build terminates the first and starts again', async () => {
	const f = fixture();
	let builds = 0;
	f.state.exit = () => builds++ ? 0 : 'hold';
	const first = f.runner.build();
	await settle();
	const second = f.runner.build();
	expect(await first).toBe(false);
	expect(await second).toBe(true);
	expect(f.state.ran.length).toBe(2);
	expect(f.state.errors).toEqual([]);
	expect(f.state.keys.at(-1)).toBe(false);
});

test('Stop terminates a build quietly', async () => {
	const f = fixture();
	f.state.exit = () => 'hold';
	const build = f.runner.build();
	await settle();
	f.runner.stop();
	expect(await build).toBe(false);
	expect(f.state.running).toEqual([]);
	expect(f.state.errors).toEqual([]);
});

test('a failed build says so; a project without a build step offers Edit Scheme', async () => {
	const f = fixture();
	f.state.exit = () => 101;
	expect(await f.runner.build()).toBe(false);
	await settle();
	expect(f.state.errors[0]).toContain('exit code 101');
	expect(f.state.commands).toEqual([['islecode.agents.sendTask']]);
	const bare = fixture({ '/w/package.json': JSON.stringify({ scripts: { start: 'node .' } }) });
	expect(await bare.runner.build()).toBe(false);
	await settle();
	expect(bare.state.errors[0]).toContain('no build step');
	expect(bare.state.commands).toEqual([['rscode.schemes.edit']]);
});

test('Run keeps its type, fixes the project, builds and then launches', async () => {
	const f = fixture();
	f.state.exit = ran => ran.action === 'run' ? 'hold' : 0;
	const run = await session(f);
	expect(run.configuration).toMatchObject({ type: 'rscode-project', folder: '/w', kind: 'cargo', noDebug: true });
	expect(f.state.ran).toEqual([]);
	run.request('launch');
	await settle();
	expect(f.state.ran.map(ran => ran.line)).toEqual(['cargo build', 'cargo run --package app --bin app']);
	expect(run.seen()).toEqual(['initialize:true', 'initialized', 'launch:true']);
	// The program is not a build: neither Stop of builds nor another Build touches it.
	expect(f.state.keys.at(-1)).toBe(false);
	f.runner.stop();
	const rebuild = f.runner.build();
	await settle();
	expect(await rebuild).toBe(true);
	expect(f.state.running.length).toBe(1);
	f.finish(3);
	await settle();
	expect(run.messages.slice(-2).map(message => [message.event, message.body?.exitCode])).toEqual([['exited', 3], ['terminated', undefined]]);
});

test('disconnect kills the program and answers after its end', async () => {
	const f = fixture();
	f.state.exit = ran => ran.action === 'run' ? 'hold' : 0;
	const run = await session(f);
	run.request('launch');
	await settle();
	await run.request('disconnect');
	expect(f.state.running).toEqual([]);
	expect(run.seen().slice(-1)).toEqual(['disconnect:true']);
});

test('a failed build never launches', async () => {
	const f = fixture();
	f.state.exit = () => 1;
	const run = await session(f);
	run.request('launch');
	await settle();
	expect(f.state.ran.map(ran => ran.action)).toEqual(['build']);
	expect(f.state.errors[0]).toContain('failed');
	expect(run.messages.at(-1)).toMatchObject({ command: 'launch', success: false, body: { error: { showUser: false } } });
});

test('Stop during the build of a Run ends it without a launch', async () => {
	const f = fixture();
	f.state.exit = () => 'hold';
	const run = await session(f);
	run.request('launch');
	await settle();
	f.runner.stop();
	await settle();
	expect(f.state.running).toEqual([]);
	expect(f.state.ran.map(ran => ran.action)).toEqual(['build']);
	expect(f.state.errors).toEqual([]);
	expect(run.messages.at(-1)).toMatchObject({ command: 'launch', success: false });
});

test('restart stops the program, builds again and launches again', async () => {
	const f = fixture();
	f.state.exit = ran => ran.action === 'run' ? 'hold' : 0;
	const run = await session(f);
	run.request('launch');
	await settle();
	run.request('restart');
	await settle();
	expect(f.state.ran.map(ran => ran.action)).toEqual(['build', 'run', 'build', 'run']);
	expect(f.state.running.length).toBe(1);
	expect(run.seen().slice(-1)).toEqual(['restart:true']);
	// Stopped while it rebuilds: the session still ends.
	f.state.exit = () => 'hold';
	run.request('restart');
	await settle();
	f.runner.stop();
	await settle();
	expect(run.seen().slice(-2)).toEqual(['restart:false', 'terminated']);
});

test('Debug builds, then answers an lldb-dap launch of the built executable', async () => {
	const f = fixture();
	const config = await f.runner.resolve(undefined, { type: 'rscode-project', request: 'launch', name: 'Run Project' });
	expect(f.state.ran.map(ran => ran.line)).toEqual(['cargo build']);
	expect(config).toEqual({ name: 'Run Project', type: 'lldb-dap', request: 'launch', program: '/w/target/debug/app', args: [], cwd: '/w', debugAdapterExecutable: '/x/lldb-dap' });
	expect(f.state.keys).toEqual([true, false]);
});

test('several binaries are asked once; default-run is not asked', async () => {
	const f = fixture(undefined, { bins: ['a', 'b'] });
	f.state.choice = 'b';
	const debug = () => f.runner.resolve(undefined, { type: 'rscode-project' });
	expect((await debug()).program).toBe('/w/target/debug/b');
	expect((await debug()).program).toBe('/w/target/debug/b');
	expect(f.state.picks).toEqual([['a', 'b']]);
	const chosen = fixture(undefined, { bins: ['a', 'b'], defaultRun: 'b' });
	expect((await chosen.runner.resolve(undefined, {})).program).toBe('/w/target/debug/b');
	expect(chosen.state.picks).toEqual([]);
});

test('a missing debugger is named before anything builds, and Debug never becomes Run', async () => {
	const f = fixture(undefined, { debuggers: [] });
	expect(await f.runner.resolve(undefined, { type: 'rscode-project' })).toBeUndefined();
	await settle();
	expect(f.state.ran).toEqual([]);
	expect(f.state.errors[0]).toContain('llvm-vs-code-extensions.lldb-dap');
	expect(f.state.commands).toEqual([['workbench.extensions.search', 'llvm-vs-code-extensions.lldb-dap']]);
});

test('a failed or stopped build starts no debugger', async () => {
	const failed = fixture();
	failed.state.exit = () => 1;
	expect(await failed.runner.resolve(undefined, {})).toBeUndefined();
	expect(failed.state.errors.length).toBe(1);
	const stopped = fixture();
	stopped.state.exit = () => 'hold';
	const config = stopped.runner.resolve(undefined, {});
	await settle();
	stopped.runner.stop();
	expect(await config).toBeUndefined();
	expect(stopped.state.errors).toEqual([]);
});

test('other types pass through and an untrusted workspace does nothing', async () => {
	const f = fixture(undefined, { trusted: false });
	expect(await f.runner.resolve(undefined, { type: 'lldb-dap', program: '/p' })).toEqual({ type: 'lldb-dap', program: '/p' });
	expect(await f.runner.resolve(undefined, {})).toBeUndefined();
	expect(await f.runner.build()).toBe(false);
	expect(f.state.ran).toEqual([]);
});

test('a build as one command line for a copy of the folder asks nothing and writes nothing', async () => {
	const command = (files: Record<string, string>, options = {}) => {
		const f = fixture(files, options);
		return f.runner.command({ folder: '/copy', of: '/w' }).then((line: string) => ({ line, f }));
	};
	expect((await command({ '/copy/Cargo.toml': '' })).line).toBe('cargo build');
	expect((await command({ '/copy/my app/go.mod': '' })).line).toBe("(cd 'my app' && go build ./...)");
	const { line, f } = await command({ '/copy/CMakeLists.txt': '' });
	expect(line).toBe('cmake -S /copy -B /copy/build -DCMAKE_BUILD_TYPE=Debug && cmake --build /copy/build --config Debug');
	expect([...f.fs.all.keys()]).toEqual(['/copy/CMakeLists.txt']);
	expect((await command({ '/copy/readme.md': '' })).line).toBeUndefined();
	expect((await command({ '/copy/a/go.mod': '', '/copy/b/go.mod': '' })).line).toBeUndefined();
	expect((await command({ '/copy/Cargo.toml': '' }, { trusted: false })).line).toBeUndefined();
	const several = fixture({ '/copy/a/go.mod': '', '/copy/b/go.mod': '' });
	several.state.memory.set('project', '/w/b');
	expect(await several.runner.command({ folder: '/copy', of: '/w' })).toBe('(cd b && go build ./...)');
	expect(several.state.picks).toEqual([]);
});
