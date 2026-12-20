'use strict';

const { stat } = require('node:fs/promises');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');

function inside(root, file) {
	const path = relative(root, file);
	return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

async function exists(path) {
	try { return (await stat(path)).isFile(); }
	catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

async function project(root, file, config) {
	const dir = config.projectRoot && resolve(root, config.projectRoot.replaceAll('${workspaceFolder}', () => root));
	if (dir && !inside(root, dir)) throw new Error('Choose a module inside the workspace folder.');
	let module = dir || (file && inside(root, file) ? dirname(file) : root);
	for (;;) {
		const gradle = await exists(join(module, 'build.gradle.kts')) || await exists(join(module, 'build.gradle'));
		if (gradle || await exists(join(module, 'pom.xml'))) {
			const tool = gradle ? 'gradle' : 'mvn';
			const wrapper = gradle ? 'gradlew' : 'mvnw';
			let command = tool;
			for (let path = module; ; path = dirname(path)) {
				if (process.platform !== 'win32' && await exists(join(path, wrapper))) {
					command = join(path, wrapper);
					break;
				}
				if (path === root || path === dirname(path)) break;
			}
			return { module, command, args: gradle ? ['--console=plain', 'classes'] : ['compile'] };
		}
		if (dir || module === root || module === dirname(module)) break;
		module = dirname(module);
	}
	return { module: dir || root };
}

function packageName(text) {
	return text.match(/^\s*package\s+([\p{L}_$][\p{L}\p{N}_$.]*)/mu)?.[1] || '';
}

function entryPoint(file, text) {
	const kotlin = file.endsWith('.kt');
	const name = basename(file).slice(0, kotlin ? -3 : -5);
	const pkg = packageName(text);
	let owner = name;
	if (kotlin) {
		const main = /^\s*(@JvmStatic\s+)?(?:(?:public|private|internal|suspend)\s+)*fun\s+main\s*\(/m.exec(text);
		if (!main) return;
		const before = text.slice(0, main.index);
		if (main[1] || /@JvmStatic\s*$/.test(before)) {
			owner = [...before.matchAll(/\b(?:object|class)\s+(\w+)/g)].at(-1)?.[1] || name;
		} else {
			owner = text.match(/@file:JvmName\s*\(\s*"([^"]+)"\s*\)/)?.[1] || name[0].toUpperCase() + name.slice(1) + 'Kt';
		}
	} else if (!/\bvoid\s+main\s*\(/.test(text)) return;
	return pkg ? pkg + '.' + owner : owner;
}

async function configure({ root, file, config, run, document, vscode }) {
	const { module, command, args } = await project(root, file, config);
	const mixed = file?.endsWith('.kt') || await stat(join(module, 'src/main/kotlin')).then(s => s.isDirectory(), () => false);
	const type = config.engine || (mixed ? 'kotlin' : 'java');
	if (!['java', 'kotlin'].includes(type)) throw new Error('Choose the java or kotlin engine.');
	const required = type === 'java' ? ['redhat.java', 'vscjava.vscode-java-debug'] : ['fwcd.kotlin'];
	for (const id of required) {
		if (!vscode.extensions.getExtension(id)) throw new Error('Install and enable ' + id + ' to debug this project.');
	}
	const { engine, build, projectRoot, ...launch } = config;
	launch.type = type;
	if (type === 'kotlin') launch.projectRoot = module;
	if (config.request === 'attach') return { timeout: 30000, hostName: 'localhost', ...launch };
	if (!launch.mainClass && file) launch.mainClass = entryPoint(file, document.getText());
	if (!launch.mainClass) {
		launch.mainClass = await vscode.window.showInputBox({ title: 'JVM Main Class', prompt: 'Enter a fully qualified class name, e.g. demo.MainKt' });
		if (!launch.mainClass) return;
	}
	if (type === 'java') return launch;
	if (!command && build !== false && !config.preLaunchTask) throw new Error('Open a Gradle or Maven module, or set projectRoot and build: false for existing classes.');
	if (build !== false && !config.preLaunchTask) await run(command, args, module);
	return launch;
}

// JDT can resolve the compiled facade but often has no source attachment for the Kotlin file.
function kotlinReference(document, position, Range) {
	const range = document.getWordRangeAtPosition(position);
	if (!range) return;
	const word = document.getText(range);
	const line = document.lineAt(position.line).text;
	const receiver = line.slice(0, range.start.character).match(/([\p{Lu}][\p{L}\p{N}_$]*)\s*\.\s*$/u)?.[1];
	const owner = receiver || word;
	if (!/^\p{Lu}[\p{L}\p{N}_$]*$/u.test(owner)) return;
	const header = document.getText(new Range(document.positionAt(0), document.positionAt(32768)));
	const imported = [...header.matchAll(/^\s*import\s+(?:static\s+)?([\w$.]+)\s*;/gm)].find(m => m[1].endsWith('.' + owner));
	return { owner, member: receiver && word, pkg: imported ? imported[1].slice(0, -owner.length - 1) : packageName(header) };
}

function registerNavigation(vscode) {
	return vscode.languages.registerDefinitionProvider({ scheme: 'file', language: 'java' }, {
		async provideDefinition(document, position, token) {
			const ref = kotlinReference(document, position, vscode.Range);
			const folder = vscode.workspace.getWorkspaceFolder(document.uri);
			if (!ref || !folder || token.isCancellationRequested) return;
			const files = new Set([ref.owner]);
			if (ref.owner.endsWith('Kt')) {
				const stem = ref.owner.slice(0, -2);
				if (stem) { files.add(stem); files.add(stem[0].toLowerCase() + stem.slice(1)); }
			}
			const locations = [];
			for (const stem of files) {
				const pattern = new vscode.RelativePattern(folder, '**/' + stem + '.kt');
				const uris = await vscode.workspace.findFiles(pattern, '**/{build,target,.gradle}/**', 12, token);
				for (const uri of uris) {
					if (token.isCancellationRequested) return;
					const source = await vscode.workspace.openTextDocument(uri);
					const text = source.getText();
					if (packageName(text) !== ref.pkg) continue;
					const facade = text.match(/@file:JvmName\s*\(\s*"([^"]+)"\s*\)/)?.[1] || stem[0].toUpperCase() + stem.slice(1) + 'Kt';
					if (!ref.member && facade === ref.owner) {
						locations.push(new vscode.Location(uri, source.positionAt(0)));
						continue;
					}
					const symbols = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', uri);
					for (const symbol of symbols || []) {
						const name = symbol.name.split('(')[0];
						const candidates = name === ref.owner ? (ref.member ? symbol.children || [] : [symbol]) : facade === ref.owner ? [symbol] : [];
						for (const candidate of candidates) {
							if (ref.member && candidate.name.split('(')[0] !== ref.member) continue;
							if (!ref.member && name !== ref.owner) continue;
							locations.push(new vscode.Location(uri, candidate.selectionRange || candidate.range || candidate.location.range));
						}
					}
				}
			}
			return locations;
		},
	});
}

module.exports = { configure, entryPoint, registerNavigation };
