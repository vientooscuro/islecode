// SwiftPM package fixture (port/fixtures/swift/package): sourcekit-lsp features, swift tasks, lldb-dap debugging.
const { vscode, step, check, sleep, waitFor, fileUri, open, at, withAppended, errors, locations, label, hoverText, activate, debugJourney, report } = require('../lib');

const MAIN = 'Sources/journey-exe/main.swift';
const GREETER = 'Sources/Greeter/Greeter.swift';

exports.run = async () => {
	for (const id of ['swiftlang.swift-vscode', 'llvm-vs-code-extensions.lldb-dap', 'llvm-vs-code-extensions.vscode-clangd', 'sweetpad.sweetpad']) {
		await step(`extension ${id} activates`, () => activate(id), 120000);
	}

	const main = await open(MAIN);
	const greeter = await open(GREETER);
	await step('sourcekit-lsp answers', async () => {
		const symbols = await waitFor(async () => {
			const result = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', greeter.uri);
			return result?.length ? result : undefined;
		}, 240000, 'document symbols from sourcekit-lsp');
		return `${symbols.length} symbols after start`;
	}, 300000);

	await step('diagnostics for a type error, then cleared', async () => {
		// The SDK step switches the editor, which closes the earlier document objects: take fresh ones.
		const main = await open(MAIN), greeter = await open(GREETER);
		await withAppended(main, '\nlet broken: Int = "text"\n', async () => {
			const found = await waitFor(() => errors(main.uri)[0], 60000, 'an error diagnostic');
			context.error = `${found.source ?? '?'}: ${found.message}`;
		});
		await waitFor(() => errors(main.uri).length === 0, 60000, 'the diagnostics to clear');
		return context.error;
	}, 150000);

	await step('completion', async () => {
		const main = await open(MAIN), greeter = await open(GREETER);
		return withAppended(main, '\n_ = greeting.\n', async start => {
			const position = new vscode.Position(start.line + 1, '_ = greeting.'.length);
			const list = await waitFor(async () => {
				const result = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', main.uri, position);
				return result?.items.some(item => label(item) === 'text') ? result : undefined;
			}, 60000, 'completion of Greeting members');
			return `${list.items.length} items, includes text`;
		});
	}, 90000);

	await step('hover', async () => {
		const main = await open(MAIN), greeter = await open(GREETER);
		const hovers = await waitFor(async () => {
			const result = await vscode.commands.executeCommand('vscode.executeHoverProvider', main.uri, at(main, 'makeGreeting', { delta: 2 }));
			return result?.length ? result : undefined;
		}, 60000, 'hover');
		const text = hoverText(hovers);
		check(text.includes('makeGreeting'), text);
		return text.replace(/\s+/g, ' ').slice(0, 120);
	});

	await step('definition in another file', async () => {
		const main = await open(MAIN), greeter = await open(GREETER);
		const found = locations(await vscode.commands.executeCommand('vscode.executeDefinitionProvider', main.uri, at(main, 'makeGreeting', { delta: 2 })));
		check(found.some(l => l.uri.path.endsWith('Greeter.swift')), JSON.stringify(found.map(l => l.uri.toString())));
		return `${found[0].uri.path.split('/').slice(-3).join('/')}:${found[0].range.start.line + 1}`;
	});

	await step('definition into the SDK opens', async () => {
		const main = await open(MAIN), greeter = await open(GREETER);
		const found = locations(await vscode.commands.executeCommand('vscode.executeDefinitionProvider', greeter.uri, at(greeter, 'String', { delta: 2 })));
		check(found.length > 0, 'no definition for String');
		const target = found[0].uri;
		const document = await vscode.workspace.openTextDocument(target);
		await vscode.window.showTextDocument(document);
		check(document.getText().length > 0, 'the SDK document is empty');
		check(vscode.window.activeTextEditor?.document.uri.toString() === target.toString(), 'the SDK document did not become active');
		return `${target.scheme}: ${document.lineCount} lines`;
	});

	await step('swift tasks are listed', async () => {
		const tasks = await waitFor(async () => {
			const result = await vscode.tasks.fetchTasks({ type: 'swift' });
			return result.length ? result : undefined;
		}, 120000, 'swift tasks');
		context.tasks = tasks;
		return `${tasks.length} tasks: ${tasks.slice(0, 5).map(t => t.name).join(' | ')}`;
	}, 150000);

	await step('Build All runs with exit code 0', async () => {
		const task = (context.tasks ?? []).find(t => /build all/i.test(t.name));
		check(task, () => `no Build All among ${(context.tasks ?? []).map(t => t.name).join(' | ')}`);
		const seen = [];
		const ended = new Promise(resolve => {
			const subscription = vscode.tasks.onDidEndTaskProcess(e => { seen.push(`process ${e.execution.task.name}=${e.exitCode}`); if (e.execution.task.name === task.name) { subscription.dispose(); resolve(e.exitCode); } });
		});
		const finished = new Promise(resolve => {
			const subscription = vscode.tasks.onDidEndTask(e => { seen.push(`end ${e.execution.task.name}`); if (e.execution.task.name === task.name) { subscription.dispose(); resolve(true); } });
		});
		await vscode.tasks.executeTask(task);
		const code = await Promise.race([ended, finished.then(() => sleep(3000).then(() => 'onDidEndTask but no onDidEndTaskProcess')), sleep(120000).then(() => 'neither onDidEndTaskProcess nor onDidEndTask in 120 s')]);
		check(code === 0, `${code} (events: ${seen.join(', ') || 'none'})`);
		return `${task.name}: exit code 0`;
	}, 200000);

	await step('references', async () => {
		const main = await open(MAIN), greeter = await open(GREETER);
		const found = await waitFor(async () => {
			const result = locations(await vscode.commands.executeCommand('vscode.executeReferenceProvider', greeter.uri, at(greeter, 'makeGreeting', { delta: 2 })));
			return result.some(l => l.uri.path.endsWith('main.swift')) ? result : undefined;
		}, 90000, 'references including main.swift');
		return `${found.length} references in ${new Set(found.map(l => l.uri.path.split('/').pop())).size} files`;
	}, 120000);

	await step('rename edit', async () => {
		const main = await open(MAIN), greeter = await open(GREETER);
		const edit = await vscode.commands.executeCommand('vscode.executeDocumentRenameProvider', greeter.uri, at(greeter, 'makeGreeting', { delta: 2 }), 'buildGreeting');
		check(edit, 'no workspace edit');
		const files = new Set(edit.entries().map(([uri]) => uri.path.split('/').pop()));
		check(files.has('Greeter.swift') && files.has('main.swift'), () => `files: ${[...files].join(', ')}`);
		return `edits in ${[...files].join(', ')}`;
	});

	await step('document symbols', async () => {
		const main = await open(MAIN), greeter = await open(GREETER);
		const symbols = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', greeter.uri);
		const names = JSON.stringify(symbols.map(s => s.name));
		check(names.includes('Greeting') && names.includes('makeGreeting'), names);
		return `${symbols.length} top-level: ${symbols.map(s => s.name).join(', ')}`;
	});

	await step('semantic tokens', async () => {
		const main = await open(MAIN), greeter = await open(GREETER);
		const tokens = await waitFor(async () => {
			const result = await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens', greeter.uri);
			return result?.data?.length ? result : undefined;
		}, 45000, 'semantic tokens');
		const legend = await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokensLegend', greeter.uri);
		return `${tokens.data.length / 5} tokens, ${legend?.tokenTypes.length ?? 0} types in the legend`;
	}, 90000);

	// The executable is built by Build All; a failed task must not hide the debugger steps.
	await step('executable is built', async () => {
		const { existsSync } = require('node:fs');
		// SwiftPM's default build system puts products under .build/out/Products/Debug, the older one under .build/debug.
		if (!['.build/out/Products/Debug/journey-exe', '.build/debug/journey-exe'].some(path => existsSync(fileUri(path).fsPath))) {
			require('node:child_process').execFileSync('swift', ['build', '--product', 'journey-exe'], { cwd: fileUri('.').fsPath, stdio: 'ignore', timeout: 280000 });
			return 'built with swift build because Build All left no binary';
		}
		return 'by Build All';
	}, 300000);

	await debugJourney('swift debug', {
		config: { type: 'swift', request: 'launch', name: 'journey swift', target: 'journey-exe', configuration: 'debug' },
		file: MAIN,
		needle: 'print(output)',
		variables: [
			{ name: 'greeting', children: ['name', 'times'] },
			{ name: 'counter', children: [] },
		],
		evaluate: { expression: 'greeting.times', contains: '2' },
	});
};

const context = {};
