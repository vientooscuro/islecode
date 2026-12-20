'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { configure } = require('./extension');

test('build the selected .NET project before asking MSBuild for the custom output path', async () => {
	const root = __dirname;
	const program = join(root, 'custom', 'Example.dll');
	const result = await configure({
		id: 'csharp', root, config: { request: 'launch', project: '${workspaceFolder}/src/App.csproj', framework: 'net10.0' },
		async run(command, args, dir) {
			assert.equal(command, 'dotnet');
			assert.equal(dir, join(root, 'src'));
			assert.ok(args.includes('-t:Build'));
			assert.ok(args.includes('net10.0'));
			return 'Build output\n' + program + '\n';
		},
	});
	assert.equal(result.program, program);
});

test('expand native build flags before invoking the compiler without splitting paths', async () => {
	const root = mkdtempSync(join(tmpdir(), 'native build '));
	try {
		const file = join(root, 'source', 'test.cpp');
		const config = { request: 'launch', compiler: '${workspaceFolder}/clang++', compilerArgs: ['-I${fileDirname}/include'] };
		await configure({ id: 'cpp', root, file, config, outputDir: root, async run(cmd, args) {
			assert.equal(cmd, root + '/clang++');
			assert.ok(args.includes('-I' + join(root, 'source') + '/include'));
		} });
	} finally {
		rmSync(root, { recursive: true });
	}
});

test('each installed VSIX owns a distinct F5 provider, editor action and adapter', async t => {
	const output = mkdtempSync(join(tmpdir(), 'isle-plugins-'));
	t.after(() => rmSync(output, { recursive: true, force: true }));
	const paths = execFileSync('python3', [join(__dirname, 'package.py'), output], { encoding: 'utf8' }).trim().split('\n');
	const expected = new Map([
		['jvm', null], ['rust', []], ['cpp', []], ['python', ['-m', 'debugpy.adapter']],
		['csharp', ['--interpreter=vscode']], ['dart', ['debug_adapter']],
	]);
	for (const path of paths) {
		const dest = path + '.unpacked';
		execFileSync('python3', ['-m', 'zipfile', '-e', path, dest]);
		const folder = join(dest, 'extension');
		const packageJSON = require(join(folder, 'package.json'));
		const { debuggers: [entry], breakpoints, commands } = packageJSON.contributes;
		const { type, languages } = entry;
		const id = languages.length === 2 ? 'jvm' : languages[0];
		assert.equal(type, 'isle-' + id);
		assert.deepEqual(breakpoints.map(b => b.language), languages);
		assert.ok(packageJSON.activationEvents.includes('onDebugResolve:' + type));
		const workspace = { isTrusted: false, workspaceFolders: [{ uri: { fsPath: folder } }] };
		let provider, factory, start;
		const api = {
			languages: { registerDefinitionProvider() {} }, workspace, window: {}, extensions: { getExtension: () => undefined },
			commands: { registerCommand(name, action) { assert.equal(name, commands[0].command); start = action; } },
			debug: {
				registerDebugConfigurationProvider(name, value) { assert.equal(name, type); provider = value; },
				registerDebugAdapterDescriptorFactory(name, value) { assert.equal(name, type); factory = value; },
			},
			DebugAdapterExecutable: class { constructor(command, args) { this.command = command; this.args = args; } },
		};
		require(join(folder, 'extension.js')).activate({ extension: { packageJSON }, subscriptions: [], globalStorageUri: { fsPath: folder } }, api);
		assert.equal(await provider.resolveDebugConfiguration(undefined, {}), undefined);
		workspace.isTrusted = true;
		const config = { program: 'test', noDebug: true, adapterPath: 'custom' };
		assert.equal(await provider.resolveDebugConfiguration(undefined, config, { isCancellationRequested: true }), undefined);
		if (id === 'jvm') {
			assert.deepEqual(languages, ['java', 'kotlin']);
			assert.equal(factory, undefined);
			api.extensions.getExtension = name => packageJSON.extensionPack.includes(name);
			for (const engine of languages) {
				const launch = await provider.resolveDebugConfiguration(undefined, { engine, mainClass: 'demo.Main', build: false });
				assert.equal(launch.type, engine);
				assert.equal(launch.mainClass, 'demo.Main');
			}
			expected.delete(id);
			continue;
		}
		const configuration = await provider.resolveDebugConfiguration(undefined, config);
		assert.equal(configuration.type, type);
		assert.equal(configuration.program, join(folder, 'test'));
		assert.equal(configuration.request, 'launch');
		assert.equal(configuration.noDebug, true);
		const adapter = await factory.createDebugAdapterDescriptor({ configuration });
		assert.equal(adapter.command, 'custom');
		assert.deepEqual(adapter.args, expected.get(id));
		expected.delete(id);
		api.window.activeTextEditor = { document: { languageId: id, uri: { scheme: 'file', fsPath: join(folder, 'main.py') } } };
		workspace.getWorkspaceFolder = () => workspace.workspaceFolders[0];
		api.debug.startDebugging = (_, launch) => launch.type;
		assert.equal(await start(), type);
		if (id === 'python' || id === 'dart') {
			api.window.activeTextEditor.document.uri.fsPath = join(folder, id === 'dart' ? 'main.dart' : 'main.py');
			const launch = await provider.resolveDebugConfiguration({ uri: { fsPath: tmpdir() } }, {});
			assert.equal(launch.cwd, folder);
			assert.equal(launch.program, api.window.activeTextEditor.document.uri.fsPath);
			workspace.getWorkspaceFolder = () => undefined;
			await assert.rejects(provider.resolveDebugConfiguration(undefined, {}), /trusted workspace/);
		}
		if (id === 'cpp' || id === 'rust') {
			api.extensions.getExtension = () => ({});
			assert.equal((await provider.resolveDebugConfiguration(undefined, config)).type, 'lldb-dap');
		}
	}
	assert.equal(expected.size, 0);
});

test('a prebuilt Rust executable does not need an active editor for unused build flags', async () => {
	const config = { request: 'launch', program: 'ready', compilerArgs: ['${fileDirname}'] };
	let probes = 0;
	const input = { root: __dirname, id: 'rust', probe: async () => { probes++; return ''; } };
	for (const rustFormatters of [false, true]) {
		const launch = await configure({ ...input, config: { ...config, rustFormatters } });
		assert.equal(launch.program, join(__dirname, 'ready'));
		assert.equal(probes, Number(rustFormatters));
	}
});
