'use strict';
// App Log: Attach to Simulator Log Stream: pick a booted simulator and one of its apps, then follow that process's
// unified log (`log stream` inside the simulator) until the user stops it, attaches again or the simulator shuts down.
const sources = require('./sources');

const XCRUN = '/usr/bin/xcrun';
const PLUTIL = '/usr/bin/plutil';
const ENTER_NAME = 'Enter a Process Name...';

class LogStream {
	/** ingest(source, stream, text); setStreaming(boolean) mirrors the rscode.appLog.streaming context key. */
	constructor({ vscode, exec = require('./process'), ingest, setStreaming = () => {} }) {
		this.vscode = vscode;
		this.exec = exec;
		this.ingest = ingest;
		this.setStreaming = setStreaming;
		this.current = undefined;
	}

	async attach() {
		const { window } = this.vscode;
		if (process.platform !== 'darwin' || this.vscode.env?.remoteName) {
			await window.showErrorMessage('App Log: a simulator log stream needs a local Mac.');
			return;
		}
		const listed = await this.exec.capture(XCRUN, sources.bootedArgs());
		const devices = listed.code === 0 ? sources.parseBooted(listed.stdout) : [];
		if (!devices.length) {
			await window.showErrorMessage('App Log: no simulator is booted. Run the app in a simulator first.');
			return;
		}
		const device = devices.length === 1 ? devices[0]
			: (await window.showQuickPick(devices.map(item => ({ label: item.name, description: item.runtime, device: item })), { title: 'Choose a Booted Simulator' }))?.device;
		if (!device) return;
		const name = await this.chooseProcess(device);
		if (!name) return;
		this.start(device, name);
	}

	async chooseProcess(device) {
		const { window } = this.vscode;
		const apps = await this.apps(device.udid);
		const items = [];
		const user = apps.filter(app => app.user);
		const system = apps.filter(app => !app.user);
		const item = app => ({ label: app.name, description: app.bundleId, detail: app.executable, app });
		items.push(...user.map(item));
		if (system.length) items.push({ label: 'System Apps', kind: this.vscode.QuickPickItemKind?.Separator ?? -1 }, ...system.map(item));
		items.push({ label: ENTER_NAME, kind: undefined });
		const picked = await window.showQuickPick(items, { title: `Choose an App on ${device.name}`, matchOnDescription: true, matchOnDetail: true });
		if (!picked) return undefined;
		if (picked.app) return picked.app.executable;
		return window.showInputBox({
			title: 'Process Name',
			prompt: 'The name of the app\'s executable, as `log stream` matches it with process == "name".',
			validateInput: value => (sources.validProcessName(value) ? undefined : 'Enter a name without quotes, backslashes or line breaks.'),
		});
	}

	/** The simulator's apps; an empty list when simctl or plutil fails, so the name can still be typed. */
	async apps(udid) {
		try {
			const listed = await this.exec.capture(XCRUN, sources.listAppsArgs(udid));
			if (listed.code !== 0) return [];
			const json = await this.exec.capture(PLUTIL, ['-convert', 'json', '-o', '-', '--', '-'], { input: listed.stdout });
			return json.code === 0 ? sources.parseApps(json.stdout) : [];
		} catch {
			return [];
		}
	}

	start(device, name) {
		this.stop();
		const controller = new AbortController();
		const current = this.current = { controller, device, name };
		this.setStreaming(true);
		const args = sources.logStreamArgs(device.udid, name);
		const done = this.exec.stream(XCRUN, args, {
			signal: controller.signal,
			onLine: line => {
				const entry = sources.parseStreamLine(line);
				if (entry) this.ingest('stream', entry.stream, entry.text);
			},
		});
		void Promise.resolve(done).catch(() => undefined).then(result => {
			if (this.current !== current) return;
			this.current = undefined;
			this.setStreaming(false);
			if (!controller.signal.aborted) {
				this.vscode.window.setStatusBarMessage?.(`App Log: the log stream of ${name} ended${result?.code ? ` (exit code ${result.code})` : ''}.`, 5000);
			}
		});
		return done;
	}

	stop() {
		const current = this.current;
		if (!current) return;
		this.current = undefined;
		current.controller.abort();
		this.setStreaming(false);
	}

	dispose() {
		this.stop();
	}
}

module.exports = { LogStream, ENTER_NAME };
