// Xcode project fixture (port/fixtures/swift/ios-app) on the simulator named by JOURNEY_SIMULATOR_UDID, through
// SweetPad and through lldb-dap directly. Slow, so it runs only for JOURNEY_SUITE=ios. JOURNEY_DERIVED_DATA is the
// build folder. SweetPad's debugger and build server use its bundled `sweetpad` CLI; SWEETPAD_CLI names another one.
const { execFileSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { vscode, step, check, sleep, waitFor, fileUri, open, at, activate, debugJourney, hoverText, folder } = require('../lib');

exports.run = async () => {
	const udid = process.env.JOURNEY_SIMULATOR_UDID;
	const derived = process.env.JOURNEY_DERIVED_DATA;
		check(udid && derived, 'JOURNEY_SIMULATOR_UDID and JOURNEY_DERIVED_DATA are required');

	// Nothing is opened yet: only the workspace contents can have activated it (`**/*.xcodeproj` names a folder).
	await step('SweetPad activates from the workspace alone', async () => {
		const extension = vscode.extensions.getExtension('sweetpad.sweetpad');
		check(extension, 'sweetpad.sweetpad is not installed');
		await waitFor(() => extension.isActive, 30000, 'SweetPad to activate by itself').catch(() => {
			throw new Error('not active 30 s after the folder opened, no editor open (activation events workspaceContains:**/*.xcodeproj, **/project.yml)');
		});
		return 'active before any file was opened';
	}, 45000);

	await step('extension sweetpad.sweetpad activates', () => activate('sweetpad.sweetpad'), 120000);
	await step('extension swiftlang.swift-vscode activates', () => activate('swiftlang.swift-vscode'), 120000);
	await step('extension llvm-vs-code-extensions.lldb-dap activates', () => activate('llvm-vs-code-extensions.lldb-dap'), 120000);

	const config = vscode.workspace.getConfiguration('sweetpad');
	const update = (key, value) => config.update(key, value, vscode.ConfigurationTarget.Workspace);
	await update('build.derivedDataPath', derived);
	await update('build.destination', { id: udid, type: 'iOSSimulator' });
	await update('build.xcodeWorkspacePath', 'JourneyApp.xcodeproj');
	await update('build.scheme', 'JourneyApp');
	if (process.env.SWEETPAD_CLI) await update('debugger.cliPath', process.env.SWEETPAD_CLI);

	await step('rscode.xcode is active with its commands', async () => {
		const extension = vscode.extensions.getExtension('rscode.xcode');
		check(extension, 'rscode.xcode is not installed');
		await extension.activate();
		const commands = (await vscode.commands.getCommands(true)).filter(c => c.startsWith('rscode.xcode.'));
		check(commands.length >= 12, `only ${commands.length} rscode.xcode commands: ${commands.join(', ')} (registered only once a project was found, the extension sets rscode.xcode.active then)`);
		return `${commands.length} commands`;
	}, 120000);

	// A .m file must be served by one language server: clangd or sourcekit-lsp, never both. Hovers of every provider are merged.
	const serversForTally = async () => {
		const tally = await open('App/Tally.m');
		const hovers = await waitFor(async () => {
			const result = await vscode.commands.executeCommand('vscode.executeHoverProvider', tally.uri, at(tally, 'increment', { delta: 2 }));
			return result?.length ? result : undefined;
		}, 120000, 'a hover in Tally.m');
		const symbols = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', tally.uri);
		const tallies = (symbols ?? []).filter(symbol => symbol.name === 'Tally').length;
		const processes = require('node:child_process').execFileSync('ps', ['-axo', 'ppid=,comm='], { encoding: 'utf8' }).split('\n')
			.map(line => line.trim()).filter(line => line.startsWith(process.pid + ' ')).map(line => line.split('/').pop());
		check(hovers.length === 1 && tallies <= 1, `${hovers.length} hovers and ${tallies} Tally symbols; children of the host: ${processes.join(', ')}`);
		return `1 hover (${hoverText(hovers).replace(/\s+/g, ' ').slice(0, 60)}); host children: ${processes.join(', ')}`;
	};
	await step('.m file has one language server before buildServer.json', serversForTally, 180000);

	await step('SweetPad lists schemes and tasks', async () => {
		await vscode.commands.executeCommand('sweetpad.build.refreshSchemes');
		const tasks = await waitFor(async () => {
			const result = await vscode.tasks.fetchTasks({ type: 'sweetpad' });
			return result.length ? result : undefined;
		}, 60000, 'sweetpad tasks');
		const commands = (await vscode.commands.getCommands(true)).filter(c => c.startsWith('sweetpad.build.'));
		return `${tasks.length} tasks (${tasks.map(t => t.name).join(', ')}), ${commands.length} build commands; schemes show only in its tree view, which the API cannot read`;
	}, 120000);

	await step('build for the simulator with SweetPad', async () => {
		const task = (await vscode.tasks.fetchTasks({ type: 'sweetpad' })).find(t => t.definition.action === 'build');
		check(task, 'no sweetpad build task');
		const ended = new Promise(resolve => {
			const subscription = vscode.tasks.onDidEndTaskProcess(e => { if (e.execution.task.name === task.name) { subscription.dispose(); resolve(e.exitCode); } });
		});
		const finished = new Promise(resolve => {
			const subscription = vscode.tasks.onDidEndTask(e => { if (e.execution.task.name === task.name) { subscription.dispose(); resolve(true); } });
		});
		await vscode.tasks.executeTask(task);
		const code = await Promise.race([ended, finished.then(() => sleep(3000).then(() => 'no onDidEndTaskProcess')), sleep(300000).then(() => 'timeout')]);
		const app = `${derived}/Build/Products/Debug-iphonesimulator/JourneyApp.app`;
		check(existsSync(app), `exit code ${code}, no ${app}`);
		check(code === 0, `the app exists but the task reported ${code}`);
		return 'exit code 0, JourneyApp.app built';
	}, 360000);

	await step('SweetPad build server gives code intelligence', async () => {
		await vscode.commands.executeCommand('sweetpad.build.generateBuildServerConfig');
		await waitFor(() => require('node:fs').existsSync(fileUri('buildServer.json').fsPath), 60000, 'buildServer.json');
		await vscode.commands.executeCommand('swift.restartLSPServer');
		const view = await open('App/ContentView.swift');
		const found = await waitFor(async () => {
			const result = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', view.uri, at(view, 'Tally(', { delta: 2 }));
			return result?.length ? result : undefined;
		}, 240000, 'a definition of Tally');
		return `${found.length} definitions`;
	}, 420000);
	await step('.m file has one language server after buildServer.json', serversForTally, 180000);

	// CLI-free path: xcodebuild, simctl and the lldb-dap extension's attach by pid.
	const sh = (command, args, timeout = 540000) => execFileSync(command, args, { cwd: fileUri('.').fsPath, encoding: 'utf8', timeout });
	let pid;
	await step('xcodebuild, install and launch waiting for the debugger', async () => {
		// The build server may be preparing targets in the same derived data folder: wait for it, as rscode.xcode does.
		for (let attempt = 0; ; attempt++) {
			try {
				sh('xcodebuild', ['-project', 'JourneyApp.xcodeproj', '-scheme', 'JourneyApp', '-destination', `id=${udid}`, '-derivedDataPath', derived, 'CODE_SIGNING_ALLOWED=NO', 'build', '-quiet']);
				break;
			} catch (error) {
				if (attempt === 60 || !/database is locked/.test(`${error.message}${error.stdout ?? ''}${error.stderr ?? ''}`)) {
					throw error;
				}
				await new Promise(resolve => setTimeout(resolve, 2000));
			}
		}
		try { sh('xcrun', ['simctl', 'boot', udid]); } catch { /* already booted */ }
		sh('xcrun', ['simctl', 'bootstatus', udid, '-b']);
		for (let attempt = 1; ; attempt++) {
			try {
				sh('xcrun', ['simctl', 'install', udid, `${derived}/Build/Products/Debug-iphonesimulator/JourneyApp.app`]);
				break;
			} catch (error) {
				// The simulator's install service drops a request now and then, as rscode.xcode's lib/debug.js says.
				if (attempt === 3 || !/IXErrorDomain, code=2\)[\s\S]*promise/.test(`${error.message}${error.stderr ?? ''}`)) {
					throw error;
				}
				await new Promise(resolve => setTimeout(resolve, 1000));
			}
		}
		const out = sh('xcrun', ['simctl', 'launch', '--wait-for-debugger', udid, 'dev.rscode.journey.app']);
		pid = Number(out.trim().split(':').pop());
		check(pid > 0, `no pid in "${out.trim()}"`);
		return `pid ${pid}`;
	}, 660000);

	if (pid) {
		await debugJourney('lldb-dap attach', {
			attach: true,
			config: { type: 'lldb-dap', request: 'attach', name: 'journey ios attach', pid },
			file: 'App/ContentView.swift',
			needle: 'Text("Journey',
			variables: [{ name: 'self', children: [] }],
			evaluate: { expression: 'self', contains: 'ContentView' },
		});
	} else {
		await step('lldb-dap attach breakpoint stop', () => { throw new Error('skipped: the app was not launched'); });
	}
	try { sh('xcrun', ['simctl', 'terminate', udid, 'dev.rscode.journey.app'], 30000); } catch { /* not running */ }

	const sweetpadRun = {
		file: 'App/ContentView.swift',
		needle: 'Text("Journey',
		variables: [{ name: 'self', children: [] }],
		evaluate: { expression: 'self', contains: 'ContentView' },
		attach: true,
	};
	await debugJourney('rscode-xcode F5', { ...sweetpadRun, config: { type: 'rscode-xcode', request: 'launch', name: 'Xcode: Run on Simulator and Debug' } });
	try { sh('xcrun', ['simctl', 'terminate', udid, 'dev.rscode.journey.app'], 30000); } catch { /* not running */ }

	await debugJourney('sweetpad-lldb debug', { ...sweetpadRun, config: { type: 'sweetpad-lldb', request: 'launch', name: 'journey sweetpad' } });
	try { sh('xcrun', ['simctl', 'terminate', udid, 'dev.rscode.journey.app'], 30000); } catch { /* not running */ }

	await step('Xcode Tests discover and run the test target', async () => {
		const bundles = `${process.env.JOURNEY_USER_DATA}/User/globalStorage/rscode.xcode/xcresult`;
		const before = existsSync(bundles) ? require('node:fs').readdirSync(bundles) : [];
		await vscode.commands.executeCommand('rscode.xcode.test');
		const fresh = await waitFor(() => existsSync(bundles) && require('node:fs').readdirSync(bundles).find(name => name.endsWith('.xcresult') && !before.includes(name)), 540000, 'a new .xcresult from the run');
		const path = `${bundles}/${fresh}`;
		const summary = JSON.parse(await waitFor(() => { try { return sh('xcrun', ['xcresulttool', 'get', 'test-results', 'summary', '--path', path], 60000); } catch { return undefined; } }, 120000, 'the result summary'));
		check(summary.passedTests >= 1 && !summary.failedTests, `passed ${summary.passedTests}, failed ${summary.failedTests}, total ${summary.totalTestCount}`);
		return `passed ${summary.passedTests} of ${summary.totalTestCount} (discovery is seen only through the run: the API cannot read another extension's test tree)`;
	}, 700000);
};
