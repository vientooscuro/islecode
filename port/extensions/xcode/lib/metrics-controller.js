'use strict';
const { openArgs } = require('./xcode-version');
// One active sampler shared by the Debug sidebar and its editor. Only debug-provider
// can add a session. The webviews select a known entry, never a PID or an executable.
const path = require('node:path');
const vscode = require('vscode');
const { page, makeNonce } = require('./webview-page');
const { isSimulatorDebugSession } = require('../debug-provider');
const counters = require('./process-metrics');

const VIEW = 'rscode.xcode.process';
const CONTEXT = 'rscode.xcode.simulatorDebug';
const TITLES = new Map([['cpu', 'CPU'], ['memory', 'Memory'], ['energy', 'Energy'], ['disk', 'Disk'], ['network', 'Network']]);
const FIELDS = [
	'footprintBytes', 'totalMemoryBytes', 'freeMemoryBytes', 'otherMemoryBytes', 'logicalCores',
	'cpuPercent', 'systemCpuPercent', 'powerMilliwatts', 'wakeupsPerSec',
	'diskReadBps', 'diskWriteBps', 'networkInBps', 'networkOutBps',
];
const local = () => vscode.workspace.isTrusted && !vscode.env?.remoteName;

function register(env) {
	const sessions = new Map();
	const screens = new Map();
	const root = vscode.Uri.joinPath(env.context.extensionUri, 'webview');
	const options = { enableScripts: true, localResourceRoots: [root] };
	let nextId = 0;
	let selected;
	let metric = 'cpu';
	let sampler;
	let disposed = false;
	let opening = false;

	function send(screen, message) {
		if (screen?.ready && screen.owner.visible) {
			Promise.resolve(screen.owner.webview.postMessage(message)).catch(() => {});
		}
	}

	function update() {
		const choices = Array.from(sessions.values(), item => item.info);
		for (const [view, screen] of screens) {
			send(screen, {
				type: 'state', view, sessions: choices, selected: selected?.info.id, metric,
				open: screens.has('detail'), status: selected?.status, samples: selected?.samples.slice() ?? [],
			});
		}
	}

	function stop() {
		const previous = sampler;
		sampler = undefined;
		clearTimeout(previous?.timer);
		previous?.monitor?.dispose();
	}

	function start(entry) {
		entry.status = 'waiting';
		const now = Date.now();
		entry.samples = entry.samples.filter(sample => sample.time >= now - 60000 && sample.time <= now);
		const token = sampler = { entry };
		const current = () => sampler === token && selected === entry;
		const watch = () => {
			clearTimeout(token.timer);
			token.timer = setTimeout(() => {
				if (!current()) return;
				entry.status = 'stale';
				update();
			}, 3500);
			token.timer.unref?.();
		};
		watch();
		token.monitor = counters.startMetrics({
			pid: entry.info.pid,
			onSample(sample) {
				if (!current()) return;
				if (!local() || !isSimulatorDebugSession(env, entry.session)) return ended(entry.session.id);
				if (!Number.isSafeInteger(sample.time) || sample.time < 0 || sample.time > 8.64e15) return;
				const value = { time: sample.time };
				for (const key of FIELDS) {
					value[key] = Number.isFinite(sample[key]) && sample[key] >= 0 ? sample[key] : null;
				}
				// On resume the first point has no preceding interval. Do not bridge a hidden gap.
				const reset = sample.time <= entry.samples.at(-1)?.time;
				if (reset) entry.samples.length = 0;
				if (entry.status !== 'live' || reset) value.restart = true;
				entry.status = 'live';
				entry.samples.push(value);
				while (entry.samples.length > 61 || entry.samples[0].time < value.time - 60000) entry.samples.shift();
				watch();
				if (reset) return update();
				for (const screen of screens.values()) send(screen, { type: 'sample', id: entry.info.id, value });
			},
			onError() {
				if (!current()) return;
				stop();
				entry.status = 'unavailable';
				update();
			},
			onExit() {
				if (current()) ended(entry.session.id);
			},
		});
	}

	function sync() {
		const visible = [...screens.values()].some(screen => screen.owner.visible && screen.ready);
		const entry = visible && selected && selected.status !== 'unavailable' && local() && isSimulatorDebugSession(env, selected.session) ? selected : undefined;
		if (sampler?.entry !== entry) {
			stop();
			if (entry) start(entry);
		}
		update();
	}

	function select(entry) {
		if (!entry || selected === entry) return;
		selected = entry;
		sync();
	}

	function started(session) {
		if (disposed || !local() || !isSimulatorDebugSession(env, session) || sessions.has(session.id)) return;
		const config = session.configuration;
		const { pid, program } = config;
		if ((session.workspaceFolder && session.workspaceFolder.uri?.scheme !== 'file') || config.gdbRemotePort || config.gdbRemoteHostname || config.attachCommands) return;
		if (!Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff || typeof program !== 'string' || !path.isAbsolute(program)) return;
		const name = path.basename(program).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 128);
		const entry = { session, info: { id: ++nextId, pid, name }, samples: [], status: 'waiting' };
		sessions.set(session.id, entry);
		if (sessions.size === 1) void vscode.commands.executeCommand('setContext', CONTEXT, true);
		// A second attach can start while the first session is still focused on a breakpoint.
		const focused = sessions.get(vscode.debug.activeDebugSession?.id);
		if (focused && focused !== entry && selected) update();
		else select(entry);
	}

	function ended(sessionId) {
		if (!sessions.delete(sessionId)) return;
		if (selected.session.id === sessionId) {
			selected = sessions.get(vscode.debug.activeDebugSession?.id) ?? sessions.values().next().value;
		}
		if (!sessions.size) {
			void vscode.commands.executeCommand('setContext', CONTEXT, false);
			screens.get('detail')?.owner.dispose();
		}
		sync();
	}

	async function openInstruments() {
		if (opening) return;
		opening = true;
		try {
			const result = await require('../ui').runner(env).capture('open', openArgs('Instruments'), { env: { PATH: '/usr/bin:/bin' } });
			if (result.code !== 0) throw new Error();
		} catch {
			void vscode.window.showErrorMessage('Could not open Instruments. Check the Xcode installation.');
		} finally {
			opening = false;
		}
	}

	function handle(view, screen, message) {
		if (disposed || screens.get(view) !== screen || !message || typeof message !== 'object') return;
		const count = Object.keys(message).length;
		if (message.type === 'ready' && count === 1) {
			screen.ready = true;
			sync();
			return;
		}
		if (!screen.ready || !screen.owner.visible || !local() || !selected || !isSimulatorDebugSession(env, selected.session)) return;
		if (message.type === 'session' && count === 2) {
			select([...sessions.values()].find(entry => entry.info.id === message.id));
			return;
		}
		if (message.id !== selected.info.id) return;
		if (message.type === 'instruments' && count === 2 && view === 'detail') {
			return openInstruments();
		}
		if (message.type !== 'metric' || count !== 3 || !TITLES.has(message.metric)) return;
		metric = message.metric;
		const title = `${TITLES.get(metric)} Report`;
		const existing = screens.get('detail');
		if (existing) {
			existing.owner.title = title;
			if (view === 'summary') existing.owner.reveal();
		} else {
			const panel = vscode.window.createWebviewPanel('rscode.xcode.metrics', title, vscode.ViewColumn.Active, { ...options, retainContextWhenHidden: false });
			connect('detail', panel);
		}
		update();
	}

	function connect(view, owner) {
		const previous = screens.get(view);
		previous?.detach();
		const { webview } = owner;
		const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(root, file)).toString();
		const screen = { owner, ready: false, detach() {
			screens.delete(view);
			for (const listener of listeners) listener.dispose();
		} };
		screens.set(view, screen);
		const listeners = [
			webview.onDidReceiveMessage(message => handle(view, screen, message)),
			view === 'summary' ? owner.onDidChangeVisibility(sync) : owner.onDidChangeViewState(sync),
			owner.onDidDispose(() => { screen.detach(); sync(); }),
		];
		if (view === 'summary') webview.options = options;
		webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('metrics.js'), styleUri: uri('metrics.css'), title: 'Process Metrics' });
		if (previous) sync();
	}

	const provider = vscode.window.registerWebviewViewProvider(VIEW, { resolveWebviewView: owner => connect('summary', owner) });
	const focus = vscode.debug.onDidChangeActiveDebugSession(session => select(sessions.get(session?.id)));
	return { started, ended, dispose() {
		disposed = true;
		stop();
		focus.dispose();
		provider.dispose();
		const detail = screens.get('detail')?.owner;
		for (const screen of screens.values()) screen.detach();
		detail?.dispose();
		if (sessions.size) void vscode.commands.executeCommand('setContext', CONTEXT, false);
		sessions.clear();
		selected = undefined;
	} };
}

module.exports = { register };
