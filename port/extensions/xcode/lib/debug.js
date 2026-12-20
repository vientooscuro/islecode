'use strict';
const xcodebuild = require('./xcodebuild');
const simctl = require('./simctl');

const DEBUG_TYPE = 'rscode-xcode';

function dynamicConfigurations() {
	return [{ type: DEBUG_TYPE, request: 'launch', name: 'Xcode: Run on Simulator and Debug' }];
}

// The one place that decides how a destination is debugged. A later route (sweetpad-lldb, needed for physical
// devices) is another branch here; nothing else knows the routes.
function chooseDebugRoute({ destination }) {
	return /Simulator$/.test(destination?.type ?? '') && destination.type === 'iOSSimulator' ? 'lldb-dap-simulator' : 'unsupported';
}

function aborted() {
	return new Error('Cancelled');
}

// xcodebuild build, simctl install, simctl launch --wait-for-debugger; the result attaches lldb-dap to the paused process.
async function prepareSimulatorSession({ runner, container, selection, adapterPath, cwd, derivedDataPath, signal, log, lastError }) {
	const { scheme, configuration, destination } = selection;
	const target = { container, scheme, configuration, destination, derivedDataPath };
	const options = { cwd, signal };
	log(`Building ${scheme} (${configuration}) for ${destination.name ?? destination.id}`);
	const build = await runner.stream('xcodebuild', xcodebuild.buildArgs(target), { ...options, onStdout: log, onStderr: log });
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
	const udid = destination.id;
	// 149: already booted.
	const boot = await runner.capture('xcrun', simctl.bootArgs(udid), options);
	if (boot.code !== 0 && boot.code !== 149) {
		throw new Error(`Could not boot the simulator: ${boot.stderr.trim()}`);
	}
	const install = await runner.capture('xcrun', simctl.installArgs(udid, app.appPath), options);
	if (install.code !== 0) {
		throw new Error(`Could not install ${app.productName}: ${install.stderr.trim()}`);
	}
	const launch = await runner.capture('xcrun', simctl.launchArgs(udid, app.bundleId), options);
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
	};
}

module.exports = { DEBUG_TYPE, dynamicConfigurations, chooseDebugRoute, prepareSimulatorSession };
