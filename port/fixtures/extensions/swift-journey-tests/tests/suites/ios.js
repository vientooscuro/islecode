// Xcode project fixture (port/fixtures/swift/ios-app) on the simulator named by JOURNEY_SIMULATOR_UDID, through
// SweetPad and through lldb-dap directly. Slow, so it runs only for JOURNEY_SUITE=ios. JOURNEY_DERIVED_DATA is the
// build folder. SweetPad's own debugger and build server need its `sweetpad` CLI (SWEETPAD_CLI names a binary);
// without it those steps print SKIP.
const { execFileSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { vscode, step, check, sleep, waitFor, fileUri, open, at, activate, debugJourney, skip } = require('../lib');

exports.run = async () => {
	const udid = process.env.JOURNEY_SIMULATOR_UDID;
	const derived = process.env.JOURNEY_DERIVED_DATA;
	const cli = process.env.SWEETPAD_CLI;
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
	if (cli) await update('debugger.cliPath', cli);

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
		const code = await Promise.race([ended, finished.then(() => sleep(3000).then(() => 'no onDidEndTaskProcess')), sleep(550000).then(() => 'timeout')]);
		const app = `${derived}/Build/Products/Debug-iphonesimulator/JourneyApp.app`;
		check(existsSync(app), `exit code ${code}, no ${app}`);
		check(code === 0, `the app exists but the task reported ${code}`);
		return 'exit code 0, JourneyApp.app built';
	}, 600000);

	if (cli) {
		await step('SweetPad build server gives code intelligence', async () => {
			await vscode.commands.executeCommand('sweetpad.build.generateBuildServerConfig');
			check(existsSync(fileUri('buildServer.json').fsPath), 'no buildServer.json');
			await vscode.commands.executeCommand('swift.restartLSPServer');
			const view = await open('App/ContentView.swift');
			const found = await waitFor(async () => {
				const result = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', view.uri, at(view, 'Tally(', { delta: 2 }));
				return result?.length ? result : undefined;
			}, 240000, 'a definition of Tally');
			return `${found.length} definitions`;
		}, 300000);
	} else {
		skip('SweetPad build server gives code intelligence', 'needs the sweetpad CLI');
	}

	// CLI-free path: xcodebuild, simctl and the lldb-dap extension's attach by pid.
	const sh = (command, args, timeout = 540000) => execFileSync(command, args, { cwd: fileUri('.').fsPath, encoding: 'utf8', timeout });
	let pid;
	await step('xcodebuild, install and launch waiting for the debugger', async () => {
		sh('xcodebuild', ['-project', 'JourneyApp.xcodeproj', '-scheme', 'JourneyApp', '-destination', `id=${udid}`, '-derivedDataPath', derived, 'CODE_SIGNING_ALLOWED=NO', 'build', '-quiet']);
		try { sh('xcrun', ['simctl', 'boot', udid]); } catch { /* already booted */ }
		sh('xcrun', ['simctl', 'bootstatus', udid, '-b']);
		sh('xcrun', ['simctl', 'install', udid, `${derived}/Build/Products/Debug-iphonesimulator/JourneyApp.app`]);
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

	if (cli) {
		await debugJourney('sweetpad-lldb debug', {
			config: { type: 'sweetpad-lldb', request: 'launch', name: 'journey sweetpad' },
			file: 'App/ContentView.swift',
			needle: 'Text("Journey',
			variables: [{ name: 'self', children: [] }],
			evaluate: { expression: 'self', contains: 'ContentView' },
			attach: true,
		});
	} else {
		skip('sweetpad-lldb debug', 'needs the sweetpad CLI');
	}
};
