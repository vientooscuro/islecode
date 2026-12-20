'use strict';
// App Log: the console of the app being run or debugged, from three sources: a simulator Run of rscode.xcode
// (api.js::observeAppOutput), the program output of a debug session (a DebugAdapterTracker) and a simulator's unified
// log (lib/log-stream.js). Each line goes into one bounded buffer; the view groups event lines by name.
const vscode = require('vscode');
const { AppLogModel } = require('./lib/model');
const { AppLogView, VIEW } = require('./lib/view');
const { LogStream } = require('./lib/log-stream');
const { DEBUG_TYPES, createTracker } = require('./lib/sources');

const STREAMING = 'rscode.appLog.streaming';

/** The configured patterns; an untrusted workspace's own value is ignored (restrictedConfigurations). */
function eventPatterns() {
	const config = vscode.workspace.getConfiguration('rscode.appLog');
	if (vscode.workspace.isTrusted) return config.get('eventPatterns');
	const inspected = config.inspect?.('eventPatterns');
	return inspected?.globalValue ?? inspected?.defaultValue ?? config.get('eventPatterns');
}

function maxLines() {
	const value = Number(vscode.workspace.getConfiguration('rscode.appLog').get('maxLines'));
	return Number.isFinite(value) ? Math.min(500000, Math.max(1000, Math.floor(value))) : 20000;
}

let reported = '';
function reportPatternErrors(errors) {
	const text = errors.join('\n');
	if (!text || text === reported) {
		reported = text;
		return;
	}
	reported = text;
	const open = 'Open Settings';
	void Promise.resolve(vscode.window.showWarningMessage(`App Log: ${errors.length === 1 ? 'an event pattern does' : `${errors.length} event patterns do`} not compile. ${errors[0]}`, open)).then(choice => {
		if (choice === open) return vscode.commands.executeCommand('workbench.action.openSettings', 'rscode.appLog.eventPatterns');
	});
}

/** Subscribes to the simulator Runs of rscode.xcode when it is installed; it activates on its own events. */
async function observeRuns(context, model) {
	const extension = vscode.extensions.getExtension('rscode.xcode');
	if (!extension) return;
	try {
		const api = await extension.activate();
		const subscription = api?.observeAppOutput?.(line => model.ingest('run', line.stream, line.text));
		if (subscription) context.subscriptions.push(subscription);
	} catch {}
}

exports.activate = context => {
	let view;
	const model = new AppLogModel({
		maxLines: maxLines(),
		patterns: eventPatterns(),
		post: message => view?.post(message),
		state: () => ({ filters: view?.filters() }),
	});
	view = new AppLogView({ vscode, context, model });
	reportPatternErrors(model.errors);
	const stream = new LogStream({
		vscode,
		ingest: (source, kind, text) => model.ingest(source, kind, text),
		setStreaming: on => void vscode.commands.executeCommand('setContext', STREAMING, on),
	});
	const tracker = { createDebugAdapterTracker: () => createTracker((kind, text) => model.ingest('debug', kind, text)) };
	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(VIEW, view),
		...(vscode.debug.registerDebugAdapterTrackerFactory ? DEBUG_TYPES.map(type => vscode.debug.registerDebugAdapterTrackerFactory(type, tracker)) : []),
		vscode.commands.registerCommand('rscode.appLog.attachSimulator', async () => {
			await vscode.commands.executeCommand(`${VIEW}.focus`);
			await stream.attach();
		}),
		vscode.commands.registerCommand('rscode.appLog.stopStream', () => stream.stop()),
		vscode.commands.registerCommand('rscode.appLog.clear', () => model.clear()),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('rscode.appLog.eventPatterns')) reportPatternErrors(model.setPatterns(eventPatterns()));
			if (event.affectsConfiguration('rscode.appLog.maxLines')) model.setMaxLines(maxLines());
		}),
		vscode.workspace.onDidGrantWorkspaceTrust?.(() => reportPatternErrors(model.setPatterns(eventPatterns()))) ?? { dispose() {} },
		stream, view, model,
	);
	void observeRuns(context, model);
};

exports.deactivate = () => {};
