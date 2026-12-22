'use strict';
const xcodebuild = require('./xcodebuild');
const { openArgs } = require('./xcode-version');
const simctl = require('./simctl');
const diagnosticsLib = require('./diagnostics');
const { mergeSourceMap } = require('./paths');

const DEBUG_TYPE = 'rscode-xcode';

function dynamicConfigurations() {
	return [{ type: DEBUG_TYPE, request: 'launch', name: 'Xcode: Run and Debug' }];
}

// The one place that decides how a destination is debugged; nothing else knows the routes. A simulator is built,
// installed and launched paused here, then lldb-dap attaches to the pid. A device is SweetPad's: its `sweetpad-lldb`
// configuration drives the bundled `sweetpad` CLI, which starts Xcode's lldb-dap for the device (CoreDevice, iOS 17+).
function chooseDebugRoute({ destination }) {
	if (require('./selection').isMac(destination)) return 'lldb-dap-mac';
	const type = destination?.type ?? '';
	if (type === 'iOSSimulator') {
		return 'lldb-dap-simulator';
	}
	return /^(iOS|watchOS|tvOS|visionOS)Device$/.test(type) ? 'sweetpad-lldb-device' : 'unsupported';
}

// The configuration SweetPad resolves for a device: it builds, installs, launches and attaches by itself. `lldb` is
// passed to lldb-dap as written. xcodebuildArgs replaces what SweetPad derives from its settings, so it is set (with
// the settings' own `buildArgs`) only when a sanitizer needs a flag or, `ownArgs`, when they hold what SweetPad cannot know.
function deviceSessionConfig({ selection, container, cwd, diagnostics, sourceMap, buildArgs, ownArgs }) {
	const { scheme, configuration, destination } = selection;
	const flags = diagnosticsLib.buildFlags(diagnostics);
	const args = diagnosticsLib.launchArguments(diagnostics);
	const env = diagnosticsLib.launchEnvironment(diagnostics);
	return {
		type: 'sweetpad-lldb',
		request: 'launch',
		name: `Xcode: ${scheme} on ${destination.name ?? destination.id}`,
		scheme,
		configuration,
		destination: destination.id,
		[container.kind === 'workspace' ? 'workspace' : 'project']: container.path,
		cwd,
		...(args.length > 0 ? { args } : {}),
		...(Object.keys(env).length > 0 ? { env } : {}),
		...(flags.length > 0 || ownArgs ? { xcodebuildArgs: [...buildArgs, ...flags] } : {}),
		...(sourceMap.length > 0 ? { lldb: { sourceMap } } : {}),
	};
}

// What SweetPad passes to xcodebuild on its own (`sweetpad.build.args`, its derived data folder, provisioning updates
// on by default): a device session that sets xcodebuildArgs must repeat it.
function sweetpadBuildArgs({ args, derivedDataPath, allowProvisioningUpdates }) {
	const kept = [];
	const given = Array.isArray(args) ? args : [];
	for (let index = 0; index < given.length; index++) {
		if (given[index] === '-derivedDataPath') {
			index++;
		} else {
			kept.push(given[index]);
		}
	}
	return [...kept, ...(derivedDataPath ? ['-derivedDataPath', derivedDataPath] : []), ...(allowProvisioningUpdates !== false && !kept.includes('-allowProvisioningUpdates') ? ['-allowProvisioningUpdates'] : [])];
}

function aborted() {
	return new Error('Cancelled');
}

// `extra` and `environment` are the user's own for xcodebuild (build.js configuredOptions), so Run and Debug build what Build does.
async function buildApplication({ runner, container, selection, cwd, derivedDataPath, extra, environment, signal, log, lastError, diagnostics }) {
	const { scheme, configuration, destination } = selection;
	const invalid = diagnosticsLib.validate(diagnostics);
	if (invalid) {
		throw new Error(invalid);
	}
	const target = { container, scheme, configuration, destination, derivedDataPath };
	const options = { cwd, signal, ...(environment && { env: environment }) };
	log(`Building ${scheme} (${configuration}) for ${destination.name ?? destination.id}`);
	const build = await runner.stream('xcodebuild', diagnosticsLib.withFlags(xcodebuild.buildArgs(target, extra), diagnosticsLib.buildFlags(diagnostics)), { ...options, onStdout: log, onStderr: log, report: xcodebuild.report('run', target) });
	if (build.aborted || signal?.aborted) {
		throw aborted();
	}
	if (build.code !== 0) {
		const detail = lastError?.();
		throw new Error(`Build failed${detail ? `: ${detail}` : ` (exit ${build.code})`}`);
	}
	const settings = await runner.capture('xcodebuild', xcodebuild.settingsArgs(target, extra), options);
	if (settings.aborted || signal?.aborted) {
		throw aborted();
	}
	if (settings.code !== 0) {
		throw new Error('Could not read the build settings.');
	}
	return settings.stdout;
}

async function prepareMacSession({ selection, adapterPath, cwd, sourceMap = [], diagnostics = diagnosticsLib.fromSettings(() => undefined), ...options }) {
	const text = await buildApplication({ ...options, selection, diagnostics, cwd });
	const { program, developerDir } = xcodebuild.macProduct(text, selection);
	if (diagnostics.mainThreadChecker && !developerDir?.startsWith('/')) throw new Error('Xcode did not report its Developer directory.');
	return {
		type: 'lldb-dap', request: 'launch', program, cwd,
		name: `Xcode: ${selection.scheme} on ${selection.destination.name ?? selection.destination.type}`,
		args: diagnosticsLib.launchArguments(diagnostics),
		env: diagnosticsLib.launchEnvironment(diagnostics, developerDir),
		...(adapterPath ? { debugAdapterExecutable: adapterPath } : {}),
		...(sourceMap.length ? { sourceMap: mergeSourceMap({}, sourceMap) } : {}),
	};
}

// Both Run and Debug install the selected simulator app. Only Debug launches it paused. `launchEnvironment` (checked
// by diagnostics.checkLaunchEnvironment) goes to the app on top of the scheme's, and is refused before the build when
// both insert a library.
async function prepareSimulatorApp({ diagnostics = diagnosticsLib.fromSettings(() => undefined), onBuildSettings, installDelayMs, launchEnvironment, show, ...input }) {
	const { runner, selection: { destination }, cwd, signal } = input;
	const variables = diagnosticsLib.withLaunchEnvironment(diagnosticsLib.launchEnvironment(diagnostics), diagnosticsLib.checkLaunchEnvironment(launchEnvironment));
	const text = await buildApplication({ ...input, diagnostics });
	const app = xcodebuild.parseAppSettings(text);
	onBuildSettings?.(text);
	const options = { cwd, signal };
	const udid = destination.id;
	// 149: already booted.
	const boot = await runner.capture('xcrun', simctl.bootArgs(udid), options);
	if (boot.aborted || signal?.aborted) {
		throw aborted();
	}
	if (boot.code !== 0 && boot.code !== 149) {
		throw new Error(`Could not boot the simulator: ${boot.stderr.trim()}`);
	}
	// simctl boots without a window: an app launched there is running and nowhere to be seen.
	if (show) {
		await runner.capture('open', openArgs('Simulator'), options);
		if (signal?.aborted) throw aborted();
	}
	const install = await simctl.installApp(args => runner.capture('xcrun', args, options), udid, app.appPath, installDelayMs);
	if (install.aborted || signal?.aborted) {
		throw aborted();
	}
	if (install.code !== 0) {
		throw new Error(`Could not install ${app.productName}: ${install.stderr.trim()}`);
	}
	const environment = diagnosticsLib.prefixed(variables, 'SIMCTL_CHILD_');
	const launchOptions = Object.keys(environment).length > 0 ? { ...options, env: { ...process.env, ...environment } } : options;
	return { app, udid, launchOptions, args: diagnosticsLib.launchArguments(diagnostics) };
}

// `output` ({ stdout, stderr } files) keeps the app's streams; onLaunch({ udid, bundleId, pid }) follows the launch.
async function prepareSimulatorSession(options) {
	const { runner, selection: { destination }, adapterPath, cwd, sourceMap = [], log, output, onLaunch } = options;
	const { app, udid, launchOptions, args } = await prepareSimulatorApp(options);
	// Written to a file, stdout is block-buffered unless Foundation turns buffering off, as Xcode asks it to.
	const unbuffered = output && !process.env.SIMCTL_CHILD_NSUnbufferedIO && !launchOptions.env?.SIMCTL_CHILD_NSUnbufferedIO
		? { ...launchOptions, env: { ...(launchOptions.env ?? process.env), SIMCTL_CHILD_NSUnbufferedIO: 'YES' } } : launchOptions;
	const launch = await runner.capture('xcrun', simctl.launchArgs(udid, app.bundleId, args, output), unbuffered);
	if (launch.aborted) {
		throw aborted();
	}
	const { pid } = simctl.parseLaunch(launch.code === 0 ? launch.stdout : launch.stderr || launch.stdout);
	log(`Launched ${app.bundleId}, pid ${pid}, waiting for the debugger`);
	onLaunch?.({ udid, bundleId: app.bundleId, pid });
	return {
		type: 'lldb-dap',
		request: 'attach',
		name: `Xcode: ${app.productName} on ${destination.name ?? udid}`,
		pid,
		...(adapterPath ? { debugAdapterExecutable: adapterPath } : {}),
		program: `${app.appPath}/${app.executable}`,
		cwd,
		...(sourceMap.length > 0 ? { sourceMap: mergeSourceMap({}, sourceMap) } : {}),
	};
}

module.exports = { DEBUG_TYPE, dynamicConfigurations, chooseDebugRoute, deviceSessionConfig, sweetpadBuildArgs, prepareMacSession, prepareSimulatorApp, prepareSimulatorSession };
