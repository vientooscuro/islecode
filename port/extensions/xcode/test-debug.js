'use strict';
// The Debug profile of Xcode Tests: build for testing, find the test host in the .xctestrun, start an lldb-dap attach
// that waits for the host, and hand back the arguments of `test-without-building`. The logic is in lib/xctest-debug.js.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { attach } = require('./lib/test-attach');
const vscode = require('vscode');
const xcodebuild = require('./lib/xcodebuild');
const xctest = require('./lib/xctest-debug');
const { isMac } = require('./lib/selection');
const diagnostics = require('./lib/diagnostics');
const simulatorUse = require('./lib/simulator-use');
const { aliasSourceMap } = require('./lib/paths');
const ui = require('./ui');

const LLDB_DAP = 'llvm-vs-code-extensions.lldb-dap';

async function prepare(options) {
	const { env, selection } = options;
	if (!vscode.workspace.isTrusted || vscode.env?.remoteName) {
		throw new Error('Debugging tests needs a trusted local workspace.');
	}
	if (!isMac(selection.destination) && selection.destination.type !== 'iOSSimulator') {
		throw new Error('Choose a Mac, Mac Catalyst or an iOS simulator to debug tests.');
	}
	if (!vscode.extensions.getExtension(LLDB_DAP)) {
		throw new Error('Debugging tests needs the LLDB DAP extension (llvm-vs-code-extensions.lldb-dap), which is not installed or disabled.');
	}
	if (isMac(selection.destination)) return prepareRunner(options);
	const udid = selection.destination.id.toUpperCase();
	const simulators = env.runSimulators ??= new Set();
	if (simulators.has(udid) || [...(env.simulators ?? [])].some(app => app.udid.toUpperCase() === udid)) {
		throw new Error('A run or debug session is using this simulator. Stop it or choose another simulator.');
	}
	simulators.add(udid);
	const use = simulatorUse.hold(env, udid);
	const release = () => {
		simulators.delete(udid);
		use.dispose();
	};
	try {
		await use.ready(options.signal);
		const session = await prepareRunner(options);
		let released = false;
		return {
			...session,
			async stop() {
				if (released) return;
				released = true;
				try {
					await session.stop();
				} finally {
					release();
				}
			},
		};
	} catch (error) {
		release();
		throw error;
	}
}

async function prepareRunner({ env, runner, selection, testPlan, args, signal, output }) {
	const scheme = require('./diagnostics-commands').current();
	signal.throwIfAborted();
	const target = { container: env.container, ...selection, derivedDataPath: ui.derivedDataPath(env) };
	const built = await runner.stream('xcodebuild', diagnostics.withFlags([...xcodebuild.selectionArgs(target), ...(target.derivedDataPath ? ['-derivedDataPath', target.derivedDataPath] : []), ...(testPlan ? ['-testPlan', testPlan] : []), 'build-for-testing'], diagnostics.buildFlags(scheme)), { cwd: env.root, onStdout: output, onStderr: output, report: xcodebuild.report('build-for-testing', target) });
	if (built.aborted || signal.aborted) {
		throw new Error('Cancelled');
	}
	if (built.code !== 0) {
		throw new Error('Building the tests failed. See the test output.');
	}
	const settings = await runner.capture('xcodebuild', xcodebuild.settingsArgs(target), { cwd: env.root });
	signal.throwIfAborted();
	const builtSettings = settings.code === 0 && JSON.parse(settings.stdout || '[]')[0]?.buildSettings;
	const products = builtSettings?.BUILD_DIR;
	if (!products || !path.isAbsolute(products)) {
		throw new Error('xcodebuild did not report where it built the tests.');
	}
	const files = (await fs.promises.readdir(products, { withFileTypes: true }))
		.filter(entry => entry.isFile() && entry.name.endsWith('.xctestrun')).map(entry => entry.name);
	const { host, text, file: plan } = await xctest.selectRun({
		files: await Promise.all(files.map(async name => ({ name, mtime: (await fs.promises.stat(path.join(products, name))).mtimeMs }))),
		read: name => fs.promises.readFile(path.join(products, name), 'utf8'),
		products, args, scheme: selection.scheme, destination: selection.destination, settings: builtSettings, testPlan,
	});
	const adapter = await runner.capture('xcrun', ['-f', 'lldb-dap'], { signal });
	signal.throwIfAborted();
	let temporary, session, release;
	const stop = async () => {
		await session?.stop();
		release?.();
		if (temporary) {
			await fs.promises.rm(temporary, { recursive: true, force: true }).catch(() => output('Could not remove the temporary test runner.'));
		}
	};
	try {
		let program = host.program;
		const mac = isMac(selection.destination);
		let file = mac ? plan : undefined;
		if (mac && !host.agent) {
			const info = path.join(path.dirname(program), '..', 'Info.plist');
			const binary = await runner.capture('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', info], { signal });
			const name = binary.stdout.trim();
			if (binary.code || !name || name === '.' || name === '..' || /[/\0]/.test(name)) throw new Error('Could not find the Mac test host executable.');
			program = path.join(path.dirname(program), name);
		}
		if (host.agent) {
			// Waiting for "xctest" globally can catch someone else's tests. Give this run its own agent name
			// without changing Xcode, the build products or the bundle, and keep Xcode's result collection.
			const sdk = await runner.capture('xcrun', ['--sdk', mac ? 'macosx' : 'iphonesimulator', '--show-sdk-platform-path'], { cwd: env.root, signal });
			const platform = sdk.stdout.trim();
			if (sdk.code !== 0 || !path.isAbsolute(platform) || path.basename(platform) !== (mac ? 'MacOSX.platform' : 'iPhoneSimulator.platform')) {
				throw new Error('Could not find the Xcode test agent for this destination.');
			}
			temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rscode-tests-'));
			program = path.join(temporary, 'rsx' + randomUUID().slice(0, 8));
			file = path.join(temporary, 'Debug.xctestrun');
			await fs.promises.copyFile(path.join(platform, 'Developer/Library/Xcode/Agents/xctest'), program, fs.constants.COPYFILE_EXCL);
			await fs.promises.writeFile(file, xctest.privateRun(text, products, program, selection.destination), { mode: 0o600, flag: 'wx' });
		}
		const config = xctest.attachConfig({
			name: 'Xcode Tests: ' + selection.scheme + ' ' + randomUUID().slice(0, 8),
			program,
			adapterPath: adapter.code === 0 ? adapter.stdout.trim() || undefined : undefined,
			cwd: env.root,
			sourceMap: aliasSourceMap({ roots: [env.root].filter(Boolean) }),
		});
		if (mac) {
			release = xctest.reserveMacHost(env, program);
			require('./lib/metric-sessions').trackLaunch(env, config, selection.destination.type);
		}
		session = await attach({ debug: vscode.debug, folder: vscode.workspace.workspaceFolders?.[0], config, signal, waitForProcess: mac });
		return { args: xctest.withoutBuilding(args, file), check: session.check, stop };
	} catch (error) {
		await stop();
		throw error;
	}
}

module.exports = { prepare };
