'use strict';
// The Debug profile of Xcode Tests: build for testing, find the test host in the .xctestrun, start an lldb-dap attach
// that waits for the host, and hand back the arguments of `test-without-building`. The logic is in lib/xctest-debug.js.
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const xcodebuild = require('./lib/xcodebuild');
const xctest = require('./lib/xctest-debug');
const diagnostics = require('./lib/diagnostics');
const { aliasSourceMap } = require('./lib/paths');
const ui = require('./ui');

const LLDB_DAP = 'llvm-vs-code-extensions.lldb-dap';

async function prepare({ env, runner, selection, testPlan, args, signal, output }) {
	if (selection.destination.type !== 'iOSSimulator') {
		throw new Error('Debugging tests works on an iOS simulator only.');
	}
	if (!vscode.extensions.getExtension(LLDB_DAP)) {
		throw new Error('Debugging tests needs the LLDB DAP extension (llvm-vs-code-extensions.lldb-dap), which is not installed or disabled.');
	}
	const scheme = require('./diagnostics-commands').current();
	const target = { container: env.container, ...selection, derivedDataPath: ui.derivedDataPath(env) };
	const built = await runner.stream('xcodebuild', diagnostics.withFlags([...xcodebuild.selectionArgs(target), ...(target.derivedDataPath ? ['-derivedDataPath', target.derivedDataPath] : []), ...(testPlan ? ['-testPlan', testPlan] : []), 'build-for-testing'], diagnostics.buildFlags(scheme)), { cwd: env.root, onStdout: output, onStderr: output });
	if (built.aborted) {
		throw new Error('Cancelled');
	}
	if (built.code !== 0) {
		throw new Error('Building the tests failed. See the test output.');
	}
	const settings = await runner.capture('xcodebuild', xcodebuild.settingsArgs(target), { cwd: env.root });
	const products = JSON.parse(settings.stdout || '[]')[0]?.buildSettings?.BUILD_DIR;
	if (!products) {
		throw new Error('xcodebuild did not report where it built the tests.');
	}
	const files = (await fs.promises.readdir(products)).filter(name => name.endsWith('.xctestrun'));
	const found = xctest.pickXctestrun(await Promise.all(files.map(async name => ({ name, mtime: (await fs.promises.stat(path.join(products, name))).mtimeMs }))), selection.scheme);
	if (!found) {
		throw new Error('The build wrote no xctestrun file.');
	}
	const host = xctest.chooseHost(await fs.promises.readFile(path.join(products, found), 'utf8'), products);
	if (host.error) {
		throw new Error(host.error);
	}
	const adapter = await runner.capture('xcrun', ['-f', 'lldb-dap'], { signal });
	const name = `Xcode Tests: ${selection.scheme} ${Date.now()}`;
	const config = xctest.attachConfig({
		name,
		program: host.program,
		adapterPath: adapter.code === 0 ? adapter.stdout.trim() || undefined : undefined,
		cwd: env.root,
		sourceMap: aliasSourceMap({ roots: [env.root].filter(Boolean) }),
	});
	let session;
	const started = vscode.debug.onDidStartDebugSession(item => item.name === name && (session = item));
	// The attach request waits for the host, so this does not settle before xcodebuild has started it.
	void vscode.debug.startDebugging(vscode.workspace.workspaceFolders?.[0], config);
	return {
		args: xctest.withoutBuilding(args),
		stop: () => {
			started.dispose();
			return session ? vscode.debug.stopDebugging(session) : undefined;
		},
	};
}

module.exports = { prepare };
