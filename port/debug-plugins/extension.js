'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { access, readdir } = require('node:fs/promises');
const { dirname, join, resolve, relative, isAbsolute, sep } = require('node:path');
const exec = promisify(execFile);

async function run(command, args, cwd, signal) {
	try {
		return (await exec(command, args, { cwd, signal, maxBuffer: 16 * 1024 * 1024 })).stdout;
	} catch (error) {
		if (error.code === 'ENOENT') throw new Error('Cannot find ' + command + '. Check PATH and the working directory.');
		const output = error.stdout?.split('\n').map(line => {
			try { return JSON.parse(line).message?.rendered; } catch { return line; }
		}).filter(Boolean).join('\n');
		throw new Error([output, error.stderr].filter(Boolean).join('\n').trim() || error.message);
	}
}

async function dotnet({ root, file, config, run, pick }) {
	let project = config.project && resolve(root, config.project);
	if (!project) {
		const path = file && relative(root, file);
		let dir = path && !isAbsolute(path) && !path.startsWith('..' + sep) ? dirname(file) : root;
		for (;;) {
			const projects = (await readdir(dir)).filter(name => name.endsWith('.csproj')).map(label => ({ label }));
			if (projects.length) {
				const choice = projects.length === 1 ? projects[0] : await pick('Select .NET Project', projects);
				if (!choice) return;
				project = join(dir, choice.label);
				break;
			}
			if (dir === root || dir === dirname(dir)) throw new Error('Open a C# project or specify project or program.');
			dir = dirname(dir);
		}
	}
	const args = ['build', project, '-c', 'Debug', '-t:Build', '-getProperty:TargetPath'];
	if (config.framework) args.push('-f', config.framework);
	const target = (await run('dotnet', args, dirname(project))).trim().split(/\r?\n/).pop();
	if (!isAbsolute(target)) throw new Error('Cannot determine TargetPath. Select a framework or specify program.');
	return target;
}

async function python(root) {
	const win = process.platform === 'win32';
	const local = join(root, '.venv', win ? 'Scripts/python.exe' : 'bin/python');
	try { await access(local); return local; } catch { return win ? 'python' : 'python3'; }
}

// Build steps precede the host's launch variable substitution and may change the adapter type.
function buildConfig({ root, file, config }) {
	const result = { ...config };
	const expand = value => value.replace(/\$\{(workspaceFolder|file|fileDirname)\}/g, (_, name) => {
		if (name === 'workspaceFolder') return root;
		if (!file) throw new Error('Open a source file to use ' + name + '.');
		return name === 'file' ? file : dirname(file);
	});
	for (const key of ['project', 'framework', 'compiler', 'compilerArgs', 'cargoArgs']) {
		if (config[key] != null) result[key] = Array.isArray(config[key]) ? config[key].map(expand) : expand(config[key]);
	}
	return result;
}

async function configure(input) {
	const { id, file, root, config } = input;
	if (id === 'jvm') return require('./jvm').configure(input);
	const result = { ...config, cwd: config.cwd || root };
	const formatRust = id === 'rust' && config.rustFormatters !== false && !config.noDebug;
	const manifestDir = id === 'rust' && (formatRust || !config.program) ? await require('./native').cargoRoot(root, file) || null : undefined;
	if (config.program && !config.program.includes('${')) result.program = resolve(root, config.program);
	if (config.request === 'launch' && !config.program && !(id === 'python' && config.module)) {
		if (id === 'rust' || id === 'cpp') result.program = await require('./native').prepare({ ...input, manifestDir, config: buildConfig(input) });
		else if (id === 'csharp') result.program = await dotnet({ ...input, config: buildConfig(input) });
		else {
			if (!file?.endsWith(id === 'python' ? '.py' : '.dart')) throw new Error('Open a source file or specify program.');
			result.program = file;
		}
		if (!result.program) return;
	}
	if (formatRust) {
		if (config.compiler) {
			if (!file && /\$\{file(?:Dirname)?\}/.test(config.compiler)) return result;
			result.compiler = buildConfig({ root, file, config: { compiler: config.compiler } }).compiler;
		}
		return require('./rust').withFormatters(result, manifestDir || root, input.probe || input.run);
	}
	if (id === 'python') {
		result.python ||= await python(root);
		if (config.request === 'launch') result.console ??= 'internalConsole';
	}
	if (id === 'csharp' && config.request === 'launch') result.console ??= 'internalConsole';
	if (id === 'dart') result.showGettersInDebugViews ??= true;
	return result;
}

async function adapter(id, config) {
	const path = config.adapterPath;
	switch (id) {
		case 'python': return [path || config.python, ['-m', 'debugpy.adapter']];
		case 'csharp': return [path || 'netcoredbg', ['--interpreter=vscode']];
		case 'dart': return [path || 'dart', ['debug_adapter']];
		default: return [path || (process.platform === 'darwin' ? (await run('/usr/bin/xcrun', ['--find', 'lldb-dap'])).trim() : 'lldb-dap'), []];
	}
}

function activate(context, vscode = require('vscode')) {
	const [{ type, label, languages }] = context.extension.packageJSON.contributes.debuggers;
	const id = type.slice('isle-'.length);
	if (id === 'jvm') context.subscriptions.push(require('./jvm').registerNavigation(vscode));
	const native = id === 'rust' || id === 'cpp';
	const pick = (title, items) => vscode.window.showQuickPick(items, { title });
	const provider = {
		async resolveDebugConfiguration(folder, config, token) {
			if (!vscode.workspace.isTrusted || token?.isCancellationRequested) return;
			const editor = vscode.window.activeTextEditor?.document;
			const active = languages.includes(editor?.languageId) && editor.uri.scheme === 'file' ? editor.uri : undefined;
			const owner = active && vscode.workspace.getWorkspaceFolder(active);
			// Without launch.json the workbench may supply the first folder of a multi-root workspace.
			if (!config.type && !config.request && active) folder = owner;
			if (active && !owner && !folder && vscode.workspace.workspaceFolders?.length) {
				throw new Error('Open the source folder as a trusted workspace to debug this file.');
			}
			const file = !folder || folder.uri.fsPath === owner?.uri.fsPath ? active?.fsPath : undefined;
			folder ||= owner;
			const root = folder?.uri.fsPath || (file && dirname(file)) || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
			if (!root) throw new Error('Open a local workspace or source file to debug.');
			const controller = new AbortController();
			const cancel = token?.onCancellationRequested(() => controller.abort());
			try {
				const result = await configure({
					id, file, root, pick, document: editor, vscode,
					probe: (cmd, args, dir) => run(cmd, args, dir, controller.signal),
					outputDir: context.globalStorageUri.fsPath,
					config: { name: label, type, request: 'launch', ...config },
					run: (cmd, args, dir) => vscode.window.withProgress({
						location: vscode.ProgressLocation.Notification, title: 'Building ' + label, cancellable: true,
					}, async (_, progress) => {
						const listener = progress.onCancellationRequested(() => controller.abort());
						try { return await run(cmd, args, dir, controller.signal); }
						finally { listener.dispose(); }
					}),
				});
				if (!result || controller.signal.aborted) return;
				if (native && vscode.extensions.getExtension('llvm-vs-code-extensions.lldb-dap')) {
					result.type = 'lldb-dap';
					if (result.adapterPath) result.debugAdapterExecutable = result.adapterPath;
				}
				return result;
			} catch (error) {
				if (!controller.signal.aborted) throw error;
			} finally {
				cancel?.dispose();
			}
		},
	};
	context.subscriptions.push(
		vscode.debug.registerDebugConfigurationProvider(type, provider),
		...(id === 'jvm' ? [] : [vscode.debug.registerDebugAdapterDescriptorFactory(type, {
			async createDebugAdapterDescriptor(session) {
				return new vscode.DebugAdapterExecutable(...await adapter(id, session.configuration));
			},
		})]),
		vscode.commands.registerCommand(type + '.start', async () => {
			const doc = vscode.window.activeTextEditor?.document;
			if (!doc || !languages.includes(doc.languageId) || doc.uri.scheme !== 'file') throw new Error('Open a local ' + label + ' source file.');
			if (doc.isDirty && !await doc.save()) return;
			return vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(doc.uri), { type, request: 'launch', name: label });
		}),
	);
}

module.exports = { activate, configure, adapter };
