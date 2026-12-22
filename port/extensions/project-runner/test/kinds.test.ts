import { expect, test } from 'bun:test';
import { disk } from './fake';

const { detect } = require('../lib/projects');

async function plan(files: Record<string, string>, how: 'run' | 'debug', options: { replies?: Record<string, string>; type?: string; file?: string; modes?: Record<string, number>; platform?: string } = {}) {
	const fs = disk(files, options.modes);
	const project = await detect(fs, '/w');
	const ctx = {
		...project, folder: '/w', fs, platform: options.platform ?? 'linux', file: options.file, type: options.type,
		capture: async (command: string, args: string[]) => options.replies?.[`${command} ${args[0]}`] ?? '',
		pick: async (_: string, items: any[]) => items[0],
		short: (path: string) => path.slice(3),
	};
	const result = await require(`../lib/kinds/${project.kind}`)[how](ctx);
	const line = (step: any) => [step.command, ...step.args].join(' ');
	return { fs, before: result.before.map(line), get: async () => how === 'run' ? line(await result.program()) : result.config() };
}

test('Node: start after the build, dev without it, main by node', async () => {
	const pkg = (body: object, lock = 'package-lock.json') => ({ '/w/package.json': JSON.stringify(body), [`/w/${lock}`]: '' });
	const start = await plan(pkg({ scripts: { build: 'tsc', start: 'node out' } }, 'pnpm-lock.yaml'), 'run');
	expect([start.before, await start.get()]).toEqual([['pnpm run build'], 'pnpm run start']);
	const dev = await plan(pkg({ scripts: { build: 'x', dev: 'vite' } }, 'yarn.lock'), 'run');
	expect([dev.before, await dev.get()]).toEqual([[], 'yarn run dev']);
	const prestart = await plan(pkg({ scripts: { build: 'x', prestart: 'npm run build', start: 'y' } }), 'run');
	expect(prestart.before).toEqual([]);
	const main = await plan({ '/w/package.json': '{"main":"app.js","packageManager":"bun@1.0.0","scripts":{"build":"x"}}' }, 'run');
	expect([main.before, await main.get()]).toEqual([['bun run build'], 'node app.js']);
});

test('Node debugs through the JavaScript debugger', async () => {
	const debug = await plan({ '/w/package.json': '{"scripts":{"start":"node ."}}' }, 'debug');
	expect(await debug.get()).toEqual({ runtimeExecutable: 'npm', runtimeArgs: ['run', 'start'], cwd: '/w', console: 'integratedTerminal', skipFiles: ['<node_internals>/**'] });
});

test('SwiftPM runs and debugs the executable product', async () => {
	const replies = { 'swift package': '{"products":[{"name":"tool","type":{"executable":null}},{"name":"Lib","type":{"library":["automatic"]}}]}', 'swift build': '/w/.build/debug\n' };
	expect(await (await plan({ '/w/Package.swift': '' }, 'run', { replies })).get()).toBe('swift run --skip-build tool');
	expect((await (await plan({ '/w/Package.swift': '' }, 'debug', { replies })).get()).program).toBe('/w/.build/debug/tool');
});

test('CMake configures for Debug and finds executables through the File API', async () => {
	const reply = '/w/build/.cmake/api/v1/reply';
	const files = {
		'/w/CMakeLists.txt': '',
		[`${reply}/index-1.json`]: '{"objects":[{"kind":"codemodel","jsonFile":"model.json"}]}',
		[`${reply}/model.json`]: '{"configurations":[{"name":"Debug","targets":[{"jsonFile":"lib.json"},{"jsonFile":"app.json"}]}]}',
		[`${reply}/lib.json`]: '{"name":"l","type":"STATIC_LIBRARY","artifacts":[{"path":"libl.a"}]}',
		[`${reply}/app.json`]: '{"name":"app","type":"EXECUTABLE","artifacts":[{"path":"bin/app"}]}',
	};
	const run = await plan(files, 'run');
	expect(run.before).toEqual(['cmake -S /w -B /w/build -DCMAKE_BUILD_TYPE=Debug', 'cmake --build /w/build --config Debug']);
	expect(run.fs.all.has('/w/build/.cmake/api/v1/query/codemodel-v2')).toBe(true);
	expect(await run.get()).toBe('/w/build/bin/app');
	const cached = await plan({ ...files, '/w/build/CMakeCache.txt': '' }, 'debug');
	expect(cached.before[0]).toBe('cmake -S /w -B /w/build');
	expect((await cached.get()).program).toBe('/w/build/bin/app');
});

test('Make and Zig run their own target and debug what the build wrote', async () => {
	expect(await (await plan({ '/w/Makefile': 'all:\nrun: all\n' }, 'run')).get()).toBe('make run');
	expect(await (await plan({ '/w/build.zig': 'b.step("run", "x")' }, 'run')).get()).toBe('zig build run');
	const make = await plan({ '/w/Makefile': '', '/w/old': '\x7fELF', '/w/script.sh': '#!/bin/sh' }, 'debug', { modes: { '/w/old': 0o755, '/w/script.sh': 0o755, '/w/new': 0o755 } });
	await make.fs.write('/w/new', '\x7fELF');
	expect((await make.get()).program).toBe('/w/new');
	const zig = await plan({ '/w/build.zig': '', '/w/zig-out/bin/z': '\x7fELF' }, 'debug', { modes: { '/w/zig-out/bin/z': 0o755 } });
	expect((await zig.get()).program).toBe('/w/zig-out/bin/z');
});

test('Make and Zig without a run target launch what Debug would, else say there is no executable', async () => {
	const elf = { modes: { '/w/app': 0o755, '/w/zig-out/bin/z': 0o755 } };
	for (const [files, path] of [[{ '/w/Makefile': 'all:\n', '/w/app': '\x7fELF' }, '/w/app'], [{ '/w/build.zig': '', '/w/zig-out/bin/z': '\x7fELF' }, '/w/zig-out/bin/z']] as const) {
		const run = await plan(files, 'run', elf);
		expect(run.before.length).toBe(1);
		expect(await run.get()).toBe(path);
	}
	// What the build wrote wins over what lay there.
	const fresh = await plan({ '/w/Makefile': '', '/w/old': '\x7fELF' }, 'run', { modes: { '/w/old': 0o755, '/w/new': 0o755 } });
	await fresh.fs.write('/w/new', '\x7fELF');
	expect(await fresh.get()).toBe('/w/new');
	for (const marker of ['/w/Makefile', '/w/build.zig']) {
		await expect((await plan({ [marker]: '' }, 'run')).get()).rejects.toThrow('built no executable');
	}
});

test('Node without start, dev or main runs a root index.js or server.js', async () => {
	for (const file of ['index.js', 'server.js']) {
		const files = { '/w/package.json': '{"scripts":{"build":"x"}}', [`/w/${file}`]: '' };
		const run = await plan(files, 'run');
		expect([run.before, await run.get()]).toEqual([['npm run build'], `node ${file}`]);
		expect((await (await plan(files, 'debug')).get()).program).toBe(`/w/${file}`);
	}
	expect((await detect(disk({ '/w/package.json': '{}', '/w/index.js': '', '/w/Makefile': '' }), '/w')).kind).toBe('node');
	await expect(plan({ '/w/package.json': '{}' }, 'run')).rejects.toThrow('index.js');
});

test('Go, .NET and Python', async () => {
	const go = { 'go list': '/w/cmd/a\n' };
	expect(await (await plan({ '/w/go.mod': '' }, 'run', { replies: go })).get()).toBe('go run /w/cmd/a');
	expect(await (await plan({ '/w/go.mod': '' }, 'debug', { replies: go })).get()).toEqual({ mode: 'debug', program: '/w/cmd/a', cwd: '/w' });
	const sln = { '/w/A.sln': 'Project("x") = "A", "src\\A.csproj"\n"test\\T.csproj"', '/w/src/A.csproj': '<OutputType>Exe</OutputType>', '/w/test/T.csproj': '' };
	expect(await (await plan(sln, 'run')).get()).toBe('dotnet run --project /w/src/A.csproj');
	const dotnet = await plan(sln, 'debug', { replies: { 'dotnet build': '/w/src/bin/A.dll\n' } });
	expect([dotnet.before, (await dotnet.get()).program]).toEqual([['dotnet build A.sln'], '/w/src/bin/A.dll']);
	const python = { '/w/requirements.txt': '', '/w/main.py': '', '/w/.venv/bin/python': '' };
	expect(await (await plan(python, 'run')).get()).toBe('/w/.venv/bin/python main.py');
	expect(await (await plan(python, 'debug')).get()).toMatchObject({ program: '/w/main.py', python: '/w/.venv/bin/python' });
	expect(await (await plan({ '/w/manage.py': '' }, 'run')).get()).toBe('python3 manage.py runserver');
	expect(await (await plan({ '/w/setup.py': '', '/w/tool.py': '' }, 'run', { file: '/w/tool.py' })).get()).toBe('python3 /w/tool.py');
});

test('Gradle, Maven and Flutter', async () => {
	const source = { '/w/src/main/java/demo/App.java': 'package demo;\n@SpringBootApplication\nclass App { static void main(String[] a) {} }' };
	const gradle = { '/w/build.gradle': 'plugins { id "org.springframework.boot" }', '/w/gradlew': '', ...source };
	const run = await plan(gradle, 'run');
	expect([run.before, await run.get()]).toEqual([['/w/gradlew --console=plain assemble'], '/w/gradlew --console=plain bootRun']);
	expect(await (await plan(gradle, 'debug', { type: 'isle-jvm' })).get()).toEqual({ mainClass: 'demo.App', cwd: '/w', projectRoot: '/w', build: false });
	const maven = { '/w/pom.xml': '<project/>', ...source };
	expect(await (await plan(maven, 'run')).get()).toBe('mvn compile exec:java -Dexec.mainClass=demo.App');
	expect(await (await plan({ '/w/pom.xml': 'spring-boot-maven-plugin' }, 'run')).get()).toBe('mvn spring-boot:run');
	const flutter = { '/w/pubspec.yaml': 'sdk: flutter', '/w/linux/a': '' };
	expect(await (await plan(flutter, 'run')).get()).toBe('flutter run');
	expect((await (await plan(flutter, 'debug')).get()).program).toBe('/w/lib/main.dart');
});
