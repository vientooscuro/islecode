// Helpers of the journey: one `ok|FAIL <step>: <detail>` line per step, and a debug-session recorder built on a
// DebugAdapterTracker. Only the public vscode API (and node core) is used.
const vscode = require('vscode');
const fs = require('node:fs');

const scale = Number(process.env.JOURNEY_TIMEOUT_SCALE ?? 1);
// JOURNEY_ONLY=<regular expression>: only the steps it matches, to repeat one of them.
const only = process.env.JOURNEY_ONLY && new RegExp(process.env.JOURNEY_ONLY);
const failures = [];

const oneLine = value => String(value?.message ?? value).replace(/\s+/g, ' ').slice(0, 400);

function report(status, name, detail) {
	const line = `${status} ${name}: ${oneLine(detail ?? '')}`;
	console.log(line);
	if (process.env.JOURNEY_REPORT) fs.appendFileSync(process.env.JOURNEY_REPORT, line + '\n');
	if (status === 'FAIL') failures.push(name);
}

async function step(name, fn, timeoutMs = 60000) {
	if (only && !only.test(name)) return false;
	let timer;
	try {
		const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout after ${timeoutMs * scale} ms`)), timeoutMs * scale); });
		report('ok', name, await Promise.race([Promise.resolve().then(fn), timeout]));
		return true;
	} catch (error) {
		report('FAIL', name, error);
		return false;
	} finally {
		clearTimeout(timer);
	}
}

function check(condition, message) {
	if (!condition) throw new Error(typeof message === 'function' ? message() : message);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs, what) {
	const deadline = Date.now() + timeoutMs * scale;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await fn();
			if (last) return last;
		} catch (error) {
			last = error;
		}
		await sleep(250);
	}
	throw new Error(`timed out waiting for ${what}${last instanceof Error ? ` (${oneLine(last)})` : ''}`);
}

const folder = () => vscode.workspace.workspaceFolders[0];
const fileUri = relative => vscode.Uri.joinPath(folder().uri, relative);

async function open(relative) {
	const document = await vscode.workspace.openTextDocument(fileUri(relative));
	await vscode.window.showTextDocument(document);
	return document;
}

// Position of the `nth` occurrence of `needle`, `delta` characters into it.
function at(document, needle, { nth = 0, delta = 0 } = {}) {
	const text = document.getText();
	let index = -1;
	for (let i = 0; i <= nth; i++) {
		index = text.indexOf(needle, index + 1);
		check(index >= 0, `"${needle}" not found in ${document.uri.path}`);
	}
	return document.positionAt(index + delta);
}

// Appends text, runs fn, then removes it again; the document is never saved, so the servers see an unsaved edit.
async function withAppended(document, text, fn) {
	const start = document.positionAt(document.getText().length);
	const insert = new vscode.WorkspaceEdit();
	insert.insert(document.uri, start, text);
	check(await vscode.workspace.applyEdit(insert), 'applyEdit refused the insertion');
	try {
		return await fn(start);
	} finally {
		const end = document.positionAt(document.getText().length);
		const remove = new vscode.WorkspaceEdit();
		remove.delete(document.uri, new vscode.Range(start, end));
		await vscode.workspace.applyEdit(remove);
	}
}

const errors = uri => vscode.languages.getDiagnostics(uri).filter(d => d.severity === vscode.DiagnosticSeverity.Error);

const locations = result => (result ?? []).map(item => ({ uri: item.targetUri ?? item.uri, range: item.targetSelectionRange ?? item.range }));

const label = item => item.label.label ?? item.label;

const hoverText = hovers => hovers.flatMap(h => h.contents).map(c => typeof c === 'string' ? c : c.value).join('\n');

async function activate(id) {
	const extension = vscode.extensions.getExtension(id);
	check(extension, `${id} is not installed`);
	await extension.activate();
	check(extension.isActive, `${id} did not activate`);
	return `${id} ${extension.packageJSON.version}`;
}

// DAP traffic per session, seen through a tracker registered for every debug type.
const sessions = new Map();
function recorder() {
	const record = session => {
		let entry = sessions.get(session.id);
		if (!entry) sessions.set(session.id, entry = { session, messages: [], requests: [], errors: [], ended: false });
		return entry;
	};
	const disposables = [
		vscode.debug.registerDebugAdapterTrackerFactory('*', {
			createDebugAdapterTracker: session => {
				const entry = record(session);
				return {
					onWillReceiveMessage: message => entry.requests.push(message),
					onDidSendMessage: message => entry.messages.push(message),
					onError: error => entry.errors.push(oneLine(error)),
				};
			},
		}),
		vscode.debug.onDidTerminateDebugSession(session => { record(session).ended = true; }),
	];
	return { dispose: () => disposables.forEach(d => d.dispose()) };
}

const newestSince = known => [...sessions.values()].filter(entry => !known.has(entry.session.id)).at(0);

const events = (entry, name, from = 0) => entry.messages.slice(from).filter(m => m.type === 'event' && m.event === name);

// Runs the DAP journey of a launch: stop at the breakpoint, inspect, evaluate, step, continue to the end.
// `expect.variables` lists { name, children: [names], value: substring } the locals must show.
async function debugJourney(prefix, { config, file, needle, variables, evaluate, attach = false }) {
	const document = await open(file);
	const line = at(document, needle).line;
	const breakpoint = new vscode.SourceBreakpoint(new vscode.Location(document.uri, new vscode.Position(line, 0)));
	vscode.debug.addBreakpoints([breakpoint]);
	const tracker = recorder();
	const context = {};
	const request = (command, args) => context.session.customRequest(command, args);
	try {
		const stopped = await step(`${prefix} breakpoint stop`, async () => {
			const known = new Set(sessions.keys());
			const started = await vscode.debug.startDebugging(folder(), config);
			check(started, 'startDebugging returned false');
			const entry = context.entry = await waitFor(() => newestSince(known), 30000, 'a debug session');
			context.session = entry.session;
			const event = await waitFor(() => events(entry, 'stopped')[0] ?? (entry.ended ? { ended: true } : undefined), 120000, 'the stopped event');
			check(!event.ended, () => `session ended before a stop; output: ${events(entry, 'output').map(e => e.body.output).join('').slice(-300)}; errors: ${entry.errors}`);
			let current = event;
			// An attach stops the process first (entry, signal); go on to the breakpoint.
			for (let i = 0; attach && current.body.reason !== 'breakpoint' && i < 3; i++) {
				const from = entry.messages.length;
				await (context.session.customRequest('continue', { threadId: current.body.threadId }));
				current = await waitFor(() => events(entry, 'stopped', from)[0], 120000, 'the breakpoint stop after the attach stop');
			}
			context.threadId = current.body.threadId ?? (await request('threads')).threads[0]?.id;
			return `reason=${current.body.reason} thread=${current.body.threadId}`;
		}, 240000);
		const dependent = async (name, fn, timeout) => stopped
			? step(`${prefix} ${name}`, fn, timeout)
			: (report('FAIL', `${prefix} ${name}`, 'skipped: no stop at the breakpoint'), false);

		await dependent('stackTrace', async () => {
			const { stackFrames } = await request('stackTrace', { threadId: context.threadId, levels: 10 });
			const top = stackFrames[0];
			context.frame = top;
			check(top.source?.path?.endsWith(file), () => `top frame is ${top.name} at ${top.source?.path}:${top.line}`);
			check(top.line === line + 1, `stopped at line ${top.line}, breakpoint on ${line + 1}`);
			return `${top.name} at ${file}:${top.line}, ${stackFrames.length} frames`;
		});

		await dependent('scopes and variables', async () => {
			const { scopes } = await request('scopes', { frameId: context.frame.id });
			check(scopes.length > 0, 'no scopes');
			const seen = new Map();
			for (const scope of scopes) {
				const { variables: list } = await request('variables', { variablesReference: scope.variablesReference });
				list.forEach(v => seen.set(v.name, v));
			}
			context.locals = seen;
			const described = [];
			for (const expected of variables) {
				const variable = seen.get(expected.name);
				check(variable, () => `no variable ${expected.name}; saw ${[...seen.keys()].join(', ')}`);
				check(!expected.value || variable.value.includes(expected.value), `${expected.name} = ${variable.value}`);
				const children = variable.variablesReference > 0 ? (await request('variables', { variablesReference: variable.variablesReference })).variables : [];
				const names = children.map(c => c.name);
				check(expected.children.every(name => names.includes(name)), () => `${expected.name} children ${names.join(', ')}, want ${expected.children.join(', ')}`);
				described.push(`${expected.name}={${children.map(c => `${c.name}=${c.value}`).join(', ')}}`);
			}
			return described.join(' ').slice(0, 300);
		});

		await dependent('evaluate', async () => {
			const result = await request('evaluate', { expression: evaluate.expression, frameId: context.frame.id, context: 'repl' });
			check(String(result.result).includes(evaluate.contains), `${evaluate.expression} = ${result.result}`);
			return `${evaluate.expression} = ${result.result}`;
		});

		await dependent('step over', async () => {
			const from = context.entry.messages.length;
			await request('next', { threadId: context.threadId });
			await waitFor(() => events(context.entry, 'stopped', from)[0], 60000, 'the stop after next');
			const { stackFrames } = await request('stackTrace', { threadId: context.threadId, levels: 1 });
			check(stackFrames[0].line > context.frame.line, `still at line ${stackFrames[0].line}`);
			return `line ${context.frame.line} -> ${stackFrames[0].line}`;
		});

		await dependent('continue to the end', async () => {
			await request('continue', { threadId: context.threadId });
			if (attach) {
				// The attached app keeps running: it must not stop again nor end the session.
				await sleep(3000);
				check(!context.entry.ended, 'the session ended on continue');
				return 'running after continue';
			}
			await waitFor(() => context.entry.ended || events(context.entry, 'terminated')[0], 120000, 'the end of the session');
			const output = events(context.entry, 'output').map(e => e.body.output).join('');
			const exited = events(context.entry, 'exited')[0]?.body.exitCode;
			return `exit code ${exited}; output ${JSON.stringify(output.slice(-120))}`;
		}, 180000);
	} finally {
		await vscode.debug.stopDebugging().then(undefined, () => { });
		vscode.debug.removeBreakpoints([breakpoint]);
		tracker.dispose();
	}
}

const skip = (name, detail) => report('SKIP', name, detail);

module.exports = { skip, vscode, step, check, sleep, waitFor, folder, fileUri, open, at, withAppended, errors, locations, label, hoverText, activate, debugJourney, report, failures, oneLine };
