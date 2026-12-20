// Objective-C CLI fixture (port/fixtures/swift/objc-cli): clangd features and the lldb-dap type. The runner runs
// `make` first, so build/objc-cli and compile_commands.json exist.
const { vscode, step, check, waitFor, open, at, withAppended, errors, locations, hoverText, activate, debugJourney } = require('../lib');

exports.run = async () => {
	for (const id of ['llvm-vs-code-extensions.vscode-clangd', 'llvm-vs-code-extensions.lldb-dap', 'swiftlang.swift-vscode', 'sweetpad.sweetpad']) {
		await step(`extension ${id} activates`, () => activate(id), 120000);
	}
	const main = await open('src/main.m');

	await step('clangd diagnostics, then cleared', async () => {
		let message;
		await withAppended(main, '\nint broken = undefinedSymbol;\n', async () => {
			const found = await waitFor(() => errors(main.uri)[0], 120000, 'an error diagnostic');
			message = `${found.source ?? '?'}: ${found.message}`;
		});
		await waitFor(() => errors(main.uri).length === 0, 60000, 'the diagnostics to clear');
		return message;
	}, 240000);

	await step('definition of a method in .m', async () => {
		const found = await waitFor(async () => {
			const result = locations(await vscode.commands.executeCommand('vscode.executeDefinitionProvider', main.uri, at(main, '[square area]', { delta: 9 })));
			return result.length ? result : undefined;
		}, 60000, 'a definition');
		check(found.some(l => /Shape\.[hm]$/.test(l.uri.path)), JSON.stringify(found.map(l => l.uri.toString())));
		return found.map(l => `${l.uri.path.split('/').pop()}:${l.range.start.line + 1}`).join(', ');
	});

	await step('hover in .m', async () => {
		const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', main.uri, at(main, 'Shape *square', { delta: 2 }));
		check(hovers?.length, 'no hover');
		const text = hoverText(hovers);
		check(text.includes('Shape'), text);
		return text.replace(/\s+/g, ' ').slice(0, 120);
	});

	await debugJourney('lldb-dap debug', {
		config: { type: 'lldb-dap', request: 'launch', name: 'journey objc', program: '${workspaceFolder}/build/objc-cli', cwd: '${workspaceFolder}' },
		file: 'src/main.m',
		needle: 'NSLog(@"%@", DescribeShapes(shapes));',
		variables: [
			{ name: 'area', children: [], value: '9' },
			{ name: 'square', children: ['_name', '_side'] },
		],
		evaluate: { expression: '[square area]', contains: '9' },
	});
};
