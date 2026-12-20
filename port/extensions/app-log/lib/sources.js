'use strict';
// Where App Log lines come from, as pure functions: DAP output events of a debug session, the NDJSON of
// `log stream` in a simulator, and the arguments and listings of simctl.

/** The debug types of Swift and C-family apps: lldb-dap, SweetPad, the Swift extension and CodeLLDB. */
const DEBUG_TYPES = ['lldb-dap', 'sweetpad-lldb', 'swift', 'swift-lldb', 'lldb'];
/** DAP output categories that carry the program's output. `console` is the default when a category is missing. */
const OUTPUT_CATEGORIES = new Set(['stdout', 'stderr', 'console']);

/** The app output in a DAP message the adapter sent: { stream, text } of an `output` event, else undefined. */
function dapOutput(message) {
	if (message?.type !== 'event' || message.event !== 'output') return undefined;
	const body = message.body;
	if (typeof body?.output !== 'string' || body.group === 'end') return undefined;
	const stream = body.category ?? 'console';
	return OUTPUT_CATEGORIES.has(stream) ? { stream, text: body.output } : undefined;
}

/** Joins output chunks into lines per stream: an adapter can split one line over several events. */
class LineJoiner {
	constructor(onLine, maxLine = 64 * 1024) {
		this.onLine = onLine;
		this.maxLine = maxLine;
		this.partial = new Map();
	}

	push(stream, text) {
		const all = (this.partial.get(stream) ?? '') + text;
		let start = 0;
		for (let end = all.indexOf('\n'); end !== -1; end = all.indexOf('\n', start)) {
			this.onLine(stream, all.slice(start, end > start && all[end - 1] === '\r' ? end - 1 : end));
			start = end + 1;
		}
		let rest = start ? all.slice(start) : all;
		if (rest.length > this.maxLine) {
			this.onLine(stream, rest);
			rest = '';
		}
		if (rest) this.partial.set(stream, rest);
		else this.partial.delete(stream);
	}

	flush() {
		for (const [stream, rest] of this.partial) this.onLine(stream, rest);
		this.partial.clear();
	}
}

/** A DebugAdapterTracker that passes each line of the session's program output to `onLine(stream, text)`. */
function createTracker(onLine) {
	const lines = new LineJoiner(onLine);
	return {
		onDidSendMessage(message) {
			const output = dapOutput(message);
			if (output) lines.push(output.stream, output.text);
		},
		onExit: () => lines.flush(),
		onWillStopSession: () => lines.flush(),
	};
}

/** One NDJSON line of `log stream --style ndjson`: { stream, text } of a log entry, else undefined (the header line). */
function parseStreamLine(line) {
	if (!line.startsWith('{')) return undefined;
	let entry;
	try {
		entry = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (typeof entry?.eventMessage !== 'string') return undefined;
	const stream = entry.messageType === 'Error' || entry.messageType === 'Fault' ? 'stderr' : 'stdout';
	return { stream, text: entry.eventMessage };
}

/** A process name the predicate can quote. */
const validProcessName = name => typeof name === 'string' && /^[^"\\\n\r]{1,255}$/.test(name) && name.trim() === name && name !== '';

function logStreamArgs(udid, processName) {
	if (!validProcessName(processName)) throw new Error('The process name cannot contain quotes, backslashes or line breaks.');
	return ['simctl', 'spawn', udid, 'log', 'stream', '--style', 'ndjson', '--level', 'debug', '--predicate', `process == "${processName}"`];
}

const bootedArgs = () => ['simctl', 'list', 'devices', 'booted', '-j'];
const listAppsArgs = udid => ['simctl', 'listapps', udid];

/** `simctl list devices booted -j`: [{ udid, name, runtime }] of the booted simulators. */
function parseBooted(text) {
	const devices = [];
	for (const [runtime, list] of Object.entries(JSON.parse(text).devices ?? {})) {
		const label = /SimRuntime\.([A-Za-z]+)-([\d-]+)$/.exec(runtime);
		for (const device of list ?? []) {
			if (device.state === 'Booted') devices.push({ udid: device.udid, name: device.name, runtime: label ? `${label[1]} ${label[2].replaceAll('-', '.')}` : runtime });
		}
	}
	return devices;
}

/** `simctl listapps` converted to JSON: the user's apps first, then the system's, each by name. */
function parseApps(text) {
	const apps = [];
	for (const [bundleId, info] of Object.entries(JSON.parse(text) ?? {})) {
		const executable = info?.CFBundleExecutable;
		if (typeof executable !== 'string' || !validProcessName(executable)) continue;
		const name = info.CFBundleDisplayName || info.CFBundleName || executable;
		apps.push({ bundleId, executable, name: String(name), user: info.ApplicationType === 'User' });
	}
	return apps.sort((a, b) => Number(b.user) - Number(a.user) || a.name.localeCompare(b.name));
}

module.exports = { DEBUG_TYPES, OUTPUT_CATEGORIES, dapOutput, LineJoiner, createTracker, parseStreamLine, validProcessName, logStreamArgs, bootedArgs, listAppsArgs, parseBooted, parseApps };
