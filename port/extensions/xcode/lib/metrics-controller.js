'use strict';
// Share one active sampler between the Debug sidebar and editor. Only a confirmed
// debugger process or a host-side picker can supply a PID and its device.
const { openArgs } = require('./xcode-version');
const path = require('node:path');
const vscode = require('vscode');
const { page, makeNonce } = require('./webview-page');
const counters = require('./process-metrics');
const { local, processName, appleEnv } = require('../../process-metrics/service');

const VIEW = 'rscode.xcode.process';
const CONTEXT = 'rscode.xcode.processDebug';
const GRAPH = 'rscode.xcode.activeGraphProcess';
const MANUAL = 'rscode.xcode.monitoringApp';
const PROCESS = 'rscode.debug.monitoringProcess';
const TITLES = new Map([['cpu', 'CPU'], ['memory', 'Memory'], ['energy', 'Energy'], ['disk', 'Disk'], ['network', 'Network']]);
const FIELDS = [
	'footprintBytes', 'totalMemoryBytes', 'freeMemoryBytes', 'otherMemoryBytes', 'logicalCores',
	'cpuPercent', 'systemCpuPercent', 'powerMilliwatts', 'wakeupsPerSec', 'idleWakeupsPerSec',
	'appNap', 'idlePrevention', 'relativeImpact', 'powerScore',
	'diskReadBps', 'diskWriteBps', 'networkInBps', 'networkOutBps',
];

function register(env) {
	const sessions = new Map();
	const screens = new Map();
	const root = env.webviewRoot ?? vscode.Uri.joinPath(env.context.extensionUri, 'webview');
	const options = { enableScripts: true, localResourceRoots: [root] };
	let nextId = 0;
	let selected;
	let metric = 'cpu';
	let sampler;
	let disposed = false;
	let opening = false;
	let graphAvailable = false;
	const simulator = session => appleEnv() && require('../debug-provider').isSimulatorDebugSession(appleEnv(), session);
	const valid = entry => sessions.get(entry.id) === entry && (!entry.simulator || simulator(entry.session));

	function graphContext(session = vscode.debug.activeDebugSession) {
		const entry = session ? sessions.get(session.id) : selected;
		const available = !!entry && !entry.target.processOnly && !disposed && local() && valid(entry) && (!session || entry.session === session);
		if (available !== graphAvailable) {
			graphAvailable = available;
			void vscode.commands.executeCommand('setContext', GRAPH, available);
		}
	}

	function hasFrame(entry) {
		const frame = vscode.debug.activeStackItem;
		return !!entry.session && !entry.session.configuration?.noDebug && vscode.debug.activeDebugSession === entry.session &&
			frame?.session === entry.session && Number.isSafeInteger(frame.frameId);
	}

	function send(screen, message) {
		if (screen?.ready && screen.owner.visible) {
			Promise.resolve(screen.owner.webview.postMessage(message)).catch(() => {});
		}
	}

	function update() {
		// A PID and executable may be identical on two phones. The webview only needs a local ordinal.
		const devices = new Map();
		for (const { target: { device } } of sessions.values()) {
			if (device && !devices.has(device)) devices.set(device, devices.size + 1);
		}
		const choices = Array.from(sessions.values(), entry => {
			const { info, target } = entry;
			if (target.processOnly) return { ...info, graph: hasFrame(entry) ? 'frame' : false };
			return devices.size > 1 && target.device ? { ...info, deviceIndex: devices.get(target.device) } : info;
		});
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
		previous?.probe?.abort();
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
		const phone = entry.target.platform === 'iPhone';
		const source = phone ? require('./iphone-metrics') : counters;
		token.monitor = source.startMetrics({
			target: entry.target, pid: entry.info.pid,
			async onMissing() {
				if (!phone || !current() || token.probe || token.retryAt > performance.now()) return;
				if (!local() || !valid(entry)) return ended(entry.id);
				const probe = token.probe = new AbortController();
				try {
					const running = await require('./metric-sessions').phoneStillRunning(appleEnv(), entry.target, probe.signal);
					if (probe.signal.aborted || !current()) return;
					if (!running) return ended(entry.id);
					// Check a suspended app only occasionally. A fresh sample cancels the check.
					token.retryAt = performance.now() + 15000;
				} catch {
					if (probe.signal.aborted || !current()) return;
					stop();
					entry.status = 'unavailable';
					update();
				} finally {
					if (token.probe === probe) token.probe = undefined;
				}
			},
			onSample(sample) {
				if (!current()) return;
				if (phone) {
					token.probe?.abort();
					token.probe = undefined;
					token.retryAt = 0;
				}
				if (!local() || !valid(entry)) return ended(entry.id);
				if (!Number.isSafeInteger(sample.time) || sample.time < 0 || sample.time > 8.64e15) return;
				const value = { time: sample.time };
				for (const key of FIELDS) {
					value[key] = Number.isFinite(sample[key]) && sample[key] >= 0 ? sample[key] : null;
				}
				// On resume the first point has no preceding interval. Do not bridge a hidden gap.
				const reset = sample.time <= entry.samples.at(-1)?.time;
				if (reset) entry.samples.length = 0;
				if (entry.status !== 'live' || reset || (phone && sample.restart === true)) value.restart = true;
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
				if (current()) ended(entry.id);
			},
		});
	}

	function sync() {
		const visible = [...screens.values()].some(screen => screen.owner.visible && screen.ready);
		const entry = visible && selected && selected.status !== 'unavailable' && local() && valid(selected) ? selected : undefined;
		if (sampler?.entry !== entry) {
			stop();
			if (entry) start(entry);
		}
		update();
	}

	function select(entry, session = vscode.debug.activeDebugSession) {
		if (entry && selected !== entry) {
			selected = entry;
			sync();
		}
		graphContext(session);
	}

	function started(session) {
		if (disposed || !local() || !simulator(session) || sessions.has(session.id)) return;
		const config = session.configuration;
		const { pid, program } = config;
		if ((session.workspaceFolder && session.workspaceFolder.uri?.scheme !== 'file') || config.gdbRemotePort || config.gdbRemoteHostname || config.attachCommands) return;
		add(session.id, { pid, program, platform: 'simulator' }, session);
	}

	function launched(session, target) {
		if (!session?.id || !['macOS', 'macCatalyst', 'iPhone'].includes(target?.platform)) return;
		add(session.id, target, session);
	}

	function monitor(target) {
		const same = [...sessions.values()].find(row => row.target.device === target.device && row.target.pid === target.pid && row.target.program === target.program);
		if (same && ((target.started && same.target.started && same.target.started !== target.started) ||
			(same.manual && !!same.target.processOnly !== !!target.processOnly))) {
			add(Symbol('app'), target);
			ended(same.id);
			return;
		}
		if (same) {
			if (target.started) same.target.started = target.started;
			select(same);
			if (same.status === 'unavailable') retry(same);
			return;
		}
		add(Symbol('app'), target);
	}

	function add(id, target, session) {
		if (disposed || !local() || sessions.has(id)) return;
		const { pid, program, platform } = target;
		if (!counters.validPid(pid) || typeof program !== 'string' || !path.isAbsolute(program)) return;
		if ((platform === 'iPhone') !== Boolean(target.device)) return;
		const name = processName(target.label || program);
		const manual = session ? undefined : target.processOnly ? PROCESS : MANUAL;
		const entry = { id, target, session, manual, simulator: platform === 'simulator', info: { id: ++nextId, pid, name, platform }, samples: [], status: 'waiting' };
		sessions.set(id, entry);
		if (manual) void vscode.commands.executeCommand('setContext', manual, true);
		if (sessions.size === 1) void vscode.commands.executeCommand('setContext', CONTEXT, true);
		// A second attach can start while the first session is still focused on a breakpoint.
		const focused = sessions.get(vscode.debug.activeDebugSession?.id);
		if (session && focused && focused !== entry && selected) update();
		else select(entry);
	}

	function retry(entry) {
		entry.status = 'waiting';
		sync();
	}

	// Only the host can supply the target. The ordinal in a Process view is
	// scoped to its current selection and a phone PID is never a Mac PID.
	function graphTarget(session, ordinal) {
		const entry = ordinal === undefined && session ? sessions.get(session.id) : selected;
		if (!entry || entry.target.processOnly || (ordinal !== undefined && ordinal !== entry.info.id)) return;
		const current = () => !disposed && local() && valid(entry) && (ordinal !== undefined
			? entry === selected : session === vscode.debug.activeDebugSession && (session ? session === entry.session : entry === selected));
		if (!current()) return;
		const { target } = entry;
		if (target.device) return { phone: true, session: entry.session, current };
		return {
			pid: target.pid, session: entry.session, current,
			async verify(signal) {
				if (!current()) return false;
				// LLDB uses the build product for symbols. CoreSimulator runs a
				// separate copy in the app container, with a different inode.
				let program = target.program;
				if (entry.simulator) {
					const app = require('../debug-provider').simulatorAttach(appleEnv(), entry.session);
					if (!app?.udid || !app.bundleId) return false;
					const result = await require('../ui').runner(appleEnv(), signal).capture('xcrun',
						['simctl', 'get_app_container', app.udid, app.bundleId, 'app'], { signal });
					const bundle = result.stdout?.trim();
					if (!current() || signal.aborted || result.code !== 0 || !bundle || !path.isAbsolute(bundle) || !bundle.endsWith('.app')) return false;
					program = path.join(bundle, path.basename(program));
				}
				const started = await counters.identify({ pid: target.pid, program }, signal);
				if (!started || !current() || signal.aborted || (target.started && started !== target.started)) return false;
				target.started = started;
				return true;
			},
		};
	}

	function remove(entries) {
		if (!entries.length) return;
		for (const entry of entries) sessions.delete(entry.id);
		for (const key of [MANUAL, PROCESS]) {
			if (entries.some(row => row.manual === key) && ![...sessions.values()].some(row => row.manual === key)) {
				void vscode.commands.executeCommand('setContext', key, false);
			}
		}
		if (!sessions.has(selected.id)) {
			selected = sessions.get(vscode.debug.activeDebugSession?.id) ?? sessions.values().next().value;
		}
		if (!sessions.size) {
			void vscode.commands.executeCommand('setContext', CONTEXT, false);
			screens.get('detail')?.owner.dispose();
		}
		graphContext();
		sync();
	}

	function ended(sessionId) {
		const entry = sessions.get(sessionId);
		if (entry) remove([entry]);
	}

	async function openInstruments() {
		if (opening) return;
		opening = true;
		try {
			const result = await require('../ui').runner(appleEnv() ?? env).capture('open', openArgs('Instruments'), { env: { PATH: '/usr/bin:/bin' } });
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
		if (!screen.ready || !screen.owner.visible || !local() || !selected || !valid(selected)) return;
		if (message.type === 'session' && count === 2) {
			select([...sessions.values()].find(entry => entry.info.id === message.id));
			return;
		}
		if (message.id !== selected.info.id) return;
		if (count === 2 && message.type === 'memoryGraph' && (view === 'summary' || metric === 'memory')) {
			if (selected.target.processOnly) {
				if (hasFrame(selected)) return vscode.commands.executeCommand('rscode.memoryGraph.frame');
				return;
			}
			return vscode.commands.executeCommand('rscode.memoryGraph.fromProcess', selected.info.id);
		}
		if (count === 2 && message.type === 'retry' && selected.status === 'unavailable') return retry(selected);
		if (message.type === 'instruments' && count === 2 && view === 'detail') {
			return openInstruments();
		}
		if (count === 2 && view === 'detail' && metric === 'energy' && (message.type === 'findTimers' || message.type === 'findPolling')) {
			return Promise.resolve(vscode.commands.executeCommand('workbench.action.findInFiles', counters.energySearch(message.type)))
				.catch(() => vscode.window.showErrorMessage('Could not open Find in Files.'));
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
	const focus = vscode.debug.onDidChangeActiveDebugSession(session => select(sessions.get(session?.id), session));
	const frame = vscode.debug.onDidChangeActiveStackItem?.(() => {
		if (selected?.target.processOnly && selected.session) update();
	});
	return { started, launched, monitor, ended, graphTarget, release(owner) {
		remove([...sessions.values()].filter(entry => !!entry.target.processOnly === (owner === 'process')));
	}, stopMonitoring(kind) {
		const key = kind === 'process' ? PROCESS : MANUAL;
		remove([...sessions.values()].filter(entry => entry.manual === key));
	}, dispose() {
		disposed = true;
		graphContext();
		stop();
		focus.dispose();
		frame?.dispose();
		provider.dispose();
		const detail = screens.get('detail')?.owner;
		for (const screen of screens.values()) screen.detach();
		detail?.dispose();
		if (sessions.size) void vscode.commands.executeCommand('setContext', CONTEXT, false);
		for (const key of [MANUAL, PROCESS]) {
			if ([...sessions.values()].some(row => row.manual === key)) void vscode.commands.executeCommand('setContext', key, false);
		}
		sessions.clear();
		selected = undefined;
	} };
}

module.exports = { register };
