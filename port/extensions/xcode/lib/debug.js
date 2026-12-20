'use strict';
const xcodebuild = require('./xcodebuild');
const simctl = require('./simctl');
const diagnosticsLib = require('./diagnostics');
const { mergeSourceMap } = require('./paths');

const DEBUG_TYPE = 'rscode-xcode';

function dynamicConfigurations() {
	return [{ type: DEBUG_TYPE, request: 'launch', name: 'Xcode: Run on Simulator and Debug' }];
}

// The one place that decides how a destination is debugged; nothing else knows the routes. A simulator is built,
// installed and launched paused here, then lldb-dap attaches to the pid. A device is SweetPad's: its `sweetpad-lldb`
// configuration drives the bundled `sweetpad` CLI, which starts Xcode's lldb-dap for the device (CoreDevice, iOS 17+).
function chooseDebugRoute({ destination }) {
	const type = destination?.type ?? '';
	if (type === 'iOSSimulator') {
		return 'lldb-dap-simulator';
	}
	return /^(iOS|watchOS|tvOS|visionOS)Device$/.test(type) ? 'sweetpad-lldb-device' : 'unsupported';
}

// The configuration SweetPad resolves for a device: it builds, installs, launches and attaches by itself. `lldb` is
// passed to lldb-dap as written. xcodebuildArgs replaces what SweetPad derives from its settings, so it is set (with
// the settings' own `buildArgs`) only when a sanitizer needs a flag.
function deviceSessionConfig({ selection, container, cwd, diagnostics, sourceMap, buildArgs }) {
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
		...(flags.length > 0 ? { xcodebuildArgs: [...buildArgs, ...flags] } : {}),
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

// The simulator's install service sometimes drops a request right after a boot or beside another install ("Failed to
// locate promise"); the same install succeeds a moment later. An app it cannot accept fails with another code.
const DROPPED = /domain=IXErrorDomain, code=2\)[\s\S]*promise/;

async function installApp(runner, args, options, delayMs) {
	for (let attempt = 1; ; attempt++) {
		const result = await runner.capture('xcrun', args, options);
		if (attempt === 3 || result.code === 0 || result.aborted || !DROPPED.test(result.stderr)) {
			return result;
		}
		await new Promise(resolve => setTimeout(resolve, delayMs));
	}
}

// xcodebuild build, simctl install, simctl launch --wait-for-debugger; the result attaches lldb-dap to the paused process.
async function prepareSimulatorSession({ runner, container, selection, adapterPath, cwd, derivedDataPath, signal, log, lastError, onBuildSettings, diagnostics = diagnosticsLib.fromSettings(() => undefined), sourceMap = [], installDelayMs = 1000 }) {
	const { scheme, configuration, destination } = selection;
	const invalid = diagnosticsLib.validate(diagnostics);
	if (invalid) {
		throw new Error(invalid);
	}
	const target = { container, scheme, configuration, destination, derivedDataPath };
	const options = { cwd, signal };
	log(`Building ${scheme} (${configuration}) for ${destination.name ?? destination.id}`);
	const build = await runner.stream('xcodebuild', diagnosticsLib.withFlags(xcodebuild.buildArgs(target), diagnosticsLib.buildFlags(diagnostics)), { ...options, onStdout: log, onStderr: log });
	if (build.aborted) {
		throw aborted();
	}
	if (build.code !== 0) {
		const detail = lastError?.();
		throw new Error(`Build failed${detail ? `: ${detail}` : ` (exit ${build.code})`}`);
	}
	const settings = await runner.capture('xcodebuild', xcodebuild.settingsArgs(target), options);
	if (settings.aborted) {
		throw aborted();
	}
	const app = xcodebuild.parseAppSettings(settings.stdout);
	onBuildSettings?.(settings.stdout);
	const udid = destination.id;
	// 149: already booted.
	const boot = await runner.capture('xcrun', simctl.bootArgs(udid), options);
	if (boot.code !== 0 && boot.code !== 149) {
		throw new Error(`Could not boot the simulator: ${boot.stderr.trim()}`);
	}
	const install = await installApp(runner, simctl.installArgs(udid, app.appPath), options, installDelayMs);
	if (install.aborted) {
		throw aborted();
	}
	if (install.code !== 0) {
		throw new Error(`Could not install ${app.productName}: ${install.stderr.trim()}`);
	}
	const environment = diagnosticsLib.prefixed(diagnosticsLib.launchEnvironment(diagnostics), 'SIMCTL_CHILD_');
	const launchOptions = Object.keys(environment).length > 0 ? { ...options, env: { ...process.env, ...environment } } : options;
	const launch = await runner.capture('xcrun', simctl.launchArgs(udid, app.bundleId, diagnosticsLib.launchArguments(diagnostics)), launchOptions);
	if (launch.aborted) {
		throw aborted();
	}
	const { pid } = simctl.parseLaunch(launch.code === 0 ? launch.stdout : launch.stderr || launch.stdout);
	log(`Launched ${app.bundleId}, pid ${pid}, waiting for the debugger`);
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

module.exports = { DEBUG_TYPE, dynamicConfigurations, chooseDebugRoute, deviceSessionConfig, sweetpadBuildArgs, prepareSimulatorSession };
