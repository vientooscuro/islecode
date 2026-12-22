'use strict';
// The live sources the user starts: the signposts and log messages of a simulator app (`log stream` inside the
// simulator), the console of an app launched on a device (devicectl), and an os_signpost recording on a device
// (xctrace, os_signpost and os_log, read when it stops). One runs at a time; Stop ends it.
const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');
const { parseLine } = require('./patterns');
const { parseNdjsonLine, SignpostPairer, simulatorStreamArgs, quotable } = require('./signpost');
const device = require('./device');
const { tableXpath } = require('./trace-xml');

const XCRUN = '/usr/bin/xcrun';
const PLUTIL = '/usr/bin/plutil';
const ANY_APP = 'Any App';

/** `simctl list devices booted -j`: [{ udid, name, runtime }]. */
function parseBooted(text) {
	const devices = [];
	for (const [runtime, list] of Object.entries(JSON.parse(text).devices ?? {})) {
		const label = /SimRuntime\.([A-Za-z]+)-([\d-]+)$/.exec(runtime);
		for (const item of list ?? []) {
			if (item.state === 'Booted') devices.push({ udid: item.udid, name: item.name, runtime: label ? `${label[1]} ${label[2].replaceAll('-', '.')}` : runtime });
		}
	}
	return devices;
}

/** `simctl listapps` as JSON: the user's apps, [{ bundleId, name, executable }]. */
function parseSimulatorApps(text) {
	const apps = [];
	for (const [bundleId, info] of Object.entries(JSON.parse(text) ?? {})) {
		if (info?.ApplicationType !== 'User' || typeof info.CFBundleExecutable !== 'string' || !quotable(info.CFBundleExecutable)) continue;
		apps.push({ bundleId, executable: info.CFBundleExecutable, name: String(info.CFBundleDisplayName || info.CFBundleName || info.CFBundleExecutable) });
	}
	return apps.sort((a, b) => a.name.localeCompare(b.name));
}

/** The os-signpost and os-log tables of a trace exported into `dir`: the files that were written. */
async function exportTables(exec, trace, dir) {
	const files = [];
	for (const schema of ['os-signpost', 'os-log']) {
		const output = path.join(dir, `${schema}.xml`);
		const result = await exec.capture(XCRUN, device.exportArgs(trace, tableXpath(schema), output));
		if (result.code === 0 && await fsp.stat(output).then(() => true, () => false)) files.push(output);
	}
	return files;
}

class Sources {
	/**
	 * model: the FrameBudgetModel; settings(): { patterns, filter, launchArguments }; setRunning(label|undefined) mirrors
	 * the context key; importTrace(files, source) reads the tables exported from a trace.
	 */
	constructor({ vscode, model, settings, setRunning = () => {}, importTrace, exec = require('./process'), tmp = os.tmpdir() }) {
		this.vscode = vscode;
		this.model = model;
		this.settings = settings;
		this.setRunning = setRunning;
		this.importTrace = importTrace;
		this.exec = exec;
		this.tmp = tmp;
		this.current = undefined;
	}

	macOnly() {
		if (process.platform === 'darwin' && !this.vscode.env?.remoteName) return true;
		void this.vscode.window.showErrorMessage('Frame Budget: simulators and devices need a local Mac with Xcode.');
		return false;
	}

	/** Lines of app output from any source: the samples the patterns find in them. Returns whether there were any. */
	line(text, t) {
		const samples = parseLine(this.settings().patterns, text);
		if (samples.length) this.model.add(samples, t);
		return samples.length > 0;
	}

	async attachSimulator() {
		if (!this.macOnly()) return;
		const { window } = this.vscode;
		const listed = await this.exec.capture(XCRUN, ['simctl', 'list', 'devices', 'booted', '-j']);
		const booted = listed.code === 0 ? parseBooted(listed.stdout) : [];
		if (!booted.length) {
			await window.showErrorMessage('Frame Budget: no simulator is booted. Run the app in a simulator first.');
			return;
		}
		const sim = booted.length === 1 ? booted[0] : (await window.showQuickPick(booted.map(item => ({ label: item.name, description: item.runtime, item })), { title: 'Choose a Booted Simulator' }))?.item;
		if (!sim) return;
		let apps = [];
		const list = await this.exec.capture(XCRUN, ['simctl', 'listapps', sim.udid]);
		if (list.code === 0) {
			const json = await this.exec.capture(PLUTIL, ['-convert', 'json', '-o', '-', '--', '-'], { input: list.stdout });
			if (json.code === 0) apps = parseSimulatorApps(json.stdout);
		}
		const picked = await window.showQuickPick([...apps.map(app => ({ label: app.name, description: app.bundleId, app })), { label: ANY_APP, description: 'Every process of the simulator' }], { title: `Choose an App on ${sim.name}`, matchOnDescription: true });
		if (!picked) return;
		const { filter } = this.settings();
		let args;
		try {
			args = simulatorStreamArgs(sim.udid, { process: picked.app?.executable, subsystem: filter.subsystem, category: filter.category });
		} catch (error) {
			await window.showErrorMessage(`Frame Budget: ${error.message}`);
			return;
		}
		const label = `Simulator Signposts: ${picked.app?.name ?? ANY_APP}`;
		this.model.setSource({ label, device: `${sim.name} (${sim.runtime}, Simulator)` });
		const pairer = new SignpostPairer(item => this.model.add([{ stage: item.name, ms: item.ms, frame: item.frame }], item.t), { names: filter.names });
		return this.run(label, signal => this.exec.stream(XCRUN, args, {
			signal,
			onLine: text => {
				const entry = parseNdjsonLine(text);
				if (entry?.kind === 'signpost') {
					if ((!filter.subsystem || entry.subsystem === filter.subsystem) && (!filter.category || entry.category === filter.category)) pairer.push(entry);
				} else if (entry?.kind === 'log') {
					this.line(entry.text, entry.time);
				}
			},
		}));
	}

	/** The paired, connected devices, or undefined after telling the user why there are none. */
	async devices() {
		const dir = await fsp.mkdtemp(path.join(this.tmp, 'rscode-frame-budget-'));
		try {
			const output = path.join(dir, 'devices.json');
			const result = await this.exec.capture(XCRUN, device.listDevicesArgs(output));
			const found = result.code === 0 ? device.parseDevices(await fsp.readFile(output, 'utf8')).filter(item => item.paired) : [];
			if (!found.length) {
				await this.vscode.window.showErrorMessage(result.code === 0 ? 'Frame Budget: no paired device. Connect and unlock it, then pair it in Xcode.' : `Frame Budget: devicectl failed: ${result.stderr.trim().split('\n').at(-1) ?? ''}`);
				return undefined;
			}
			return found;
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	}

	async chooseDeviceApp(title) {
		const { window } = this.vscode;
		const found = await this.devices();
		if (!found) return undefined;
		const chosen = found.length === 1 ? found[0] : (await window.showQuickPick(found.map(item => ({ label: item.name, description: [item.model, item.os].filter(Boolean).join(', '), detail: item.connected ? undefined : 'Not connected', item })), { title: 'Choose a Device' }))?.item;
		if (!chosen) return undefined;
		const dir = await fsp.mkdtemp(path.join(this.tmp, 'rscode-frame-budget-'));
		let apps = [];
		try {
			const output = path.join(dir, 'apps.json');
			const result = await this.exec.capture(XCRUN, device.listAppsArgs(chosen.id, output));
			if (result.code === 0) apps = device.parseApps(await fsp.readFile(output, 'utf8'));
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
		if (!apps.length) {
			await window.showErrorMessage(`Frame Budget: no app of yours is installed on ${chosen.name}.`);
			return undefined;
		}
		const app = (await window.showQuickPick(apps.map(item => ({ label: item.name, description: item.bundleId, app: item })), { title: `${title} on ${chosen.name}`, matchOnDescription: true }))?.app;
		return app ? { device: chosen, app } : undefined;
	}

	/** Relaunches an app on a device with its stdout and stderr read live through the patterns. */
	async launchOnDevice() {
		if (!this.macOnly()) return;
		const chosen = await this.chooseDeviceApp('Choose an App to Launch');
		if (!chosen) return;
		let args;
		try {
			args = device.consoleLaunchArgs(chosen.device.id, chosen.app.bundleId, this.settings().launchArguments);
		} catch (error) {
			await this.vscode.window.showErrorMessage(`Frame Budget: ${error.message}`);
			return;
		}
		const label = `Device Console: ${chosen.app.name}`;
		this.model.setSource({ label, device: [chosen.device.name, chosen.device.model, chosen.device.os].filter(Boolean).join(', ') });
		// Written to a pipe, stdout is block-buffered: without this, print lines arrive in 4 KB blocks or at exit.
		return this.run(label, signal => this.exec.stream(XCRUN, args, { signal, env: { DEVICECTL_CHILD_NSUnbufferedIO: 'YES' }, onLine: text => this.line(text) }));
	}

	/** Records os_signpost of a running app on a device until Stop, then reads the trace. */
	async recordDevice() {
		if (!this.macOnly()) return;
		const { window } = this.vscode;
		const chosen = await this.chooseDeviceApp('Choose a Running App to Record');
		if (!chosen) return;
		const name = await window.showInputBox({
			title: 'Process Name', value: chosen.app.executable ?? chosen.app.name,
			prompt: 'The name of the app\'s running process, as xctrace attaches to it. Start the app on the device first.',
			validateInput: value => (/^[^\0\n\r]{1,255}$/.test(value) ? undefined : 'Enter a process name.'),
		});
		if (!name) return;
		const dir = await fsp.mkdtemp(path.join(this.tmp, 'rscode-frame-budget-'));
		const trace = path.join(dir, 'recording.trace');
		const label = `Device Recording: ${chosen.app.name}`;
		const deviceLabel = [chosen.device.name, chosen.device.model, chosen.device.os].filter(Boolean).join(', ');
		this.model.setSource({ label, device: deviceLabel });
		const errors = [];
		await this.run(label, signal => this.exec.stream(XCRUN, device.recordArgs(chosen.device.udid, name, trace), { signal, onLine: (text, stream) => stream === 'stderr' && errors.length < 20 && errors.push(text) }));
		try {
			const files = await exportTables(this.exec, trace, dir);
			if (!files.length) {
				await window.showErrorMessage(`Frame Budget: the recording could not be read. ${(errors.at(-1) ?? '').trim()}`);
				return;
			}
			await this.importTrace(files, { label, device: deviceLabel });
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	}

	/** Runs one source until it ends or Stop; a new source stops the one before. */
	async run(label, start) {
		this.stop();
		const controller = new AbortController();
		const current = this.current = { controller, label };
		this.setRunning(label);
		let result;
		try {
			result = await start(controller.signal);
		} catch {}
		this.model.flush();
		if (this.current === current) {
			this.current = undefined;
			this.setRunning(undefined);
			if (!controller.signal.aborted) this.vscode.window.setStatusBarMessage?.(`Frame Budget: ${label} ended${result?.code ? ` (exit code ${result.code})` : ''}.`, 5000);
		}
		return result;
	}

	stop() {
		const current = this.current;
		if (!current) return;
		this.current = undefined;
		current.controller.abort();
		this.setRunning(undefined);
	}

	dispose() {
		this.stop();
	}
}

module.exports = { Sources, parseBooted, parseSimulatorApps, exportTables, ANY_APP };
