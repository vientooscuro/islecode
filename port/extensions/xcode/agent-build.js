'use strict';
// `_isle.xcode.buildFor` of the Agents chat: builds or tests the chosen scheme in the worktree of a task, and names the
// simulator a chat may take a picture of. `prepare` gives the exact command, which the user allows in the chat, and
// `run` runs that very command once. Nothing here opens a picker: an answer says which choice is missing.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const vscode = require('vscode');
const ui = require('./ui');
const simulatorUse = require('./lib/simulator-use');
const tests = require('./lib/tests');
const { configuredOptions } = require('./build');
const { derivedDataRoot, remove } = require('./lib/derived-data');
const { createLog } = require('./lib/report-log');
const { absolutePath, containsPath, insideWorkspace } = require('./lib/safe');
const { parseDevices } = require('./lib/simctl');
const { buildArgs, destinationLabel } = require('./lib/xcodebuild');

const FOLDER = 'IsleCodeAgents';
const OWNER = '.worktree';
const RESULTS = 'Agent.xcresult';
const MAX_PLANS = 16;
const MAX_ERRORS = 40;
const MAX_WARNINGS = 10;
const MAX_FAILURES = 40;
const MAX_NOTES = 3;
const MAX_MESSAGE = 2000;
const TAIL_LINES = 60;
const TAIL_WIDTH = 400;
// What the build of a task has itself, or must not do: it never changes the account or signs.
const DROPPED = new Map([
	['-derivedDataPath', 1], ['-resultBundlePath', 1], ['-authenticationKeyPath', 1], ['-authenticationKeyID', 1],
	['-authenticationKeyIssuerID', 1], ['-allowProvisioningUpdates', 0], ['-allowProvisioningDeviceRegistration', 0],
]);

const quoted = word => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
const exists = file => fs.access(file).then(() => true, () => false);

/** The user's extra arguments for the worktree: what they name in the project's folder is there too. */
function ownArguments(args, root, worktree) {
	const kept = [];
	for (let index = 0; index < args.length; index++) {
		const values = DROPPED.get(args[index]);
		if (values === undefined) kept.push(args[index].replaceAll(root + '/', worktree + '/'));
		else index += values;
	}
	return kept;
}

/** The names of `-only-testing`, from the text the agent gave. */
function names(filter) {
	if (!filter) return [];
	const found = filter.split(',').map(name => name.trim()).filter(Boolean);
	if (filter.length > 1000 || /[\x00-\x1f\x7f]/.test(filter) || !found.length) throw new Error('The filter is up to ten names, such as Target/Suite/test, with commas between them.');
	return found.slice(0, 10);
}

/** The first text of an issue. The report hides long names and cuts, which an agent needs whole. */
function whole(line) {
	const message = /(?:fatal )?(?:error|warning):\s*(.+)$/i.exec(line)?.[1] ?? line;
	return message.replace(/ \(in target '[^']+' from project '[^']+'\)$/, '').slice(0, MAX_MESSAGE);
}

/** Reads the output of xcodebuild. */
function reader({ roots, cwd, project }) {
	const log = createLog({ roots, cwd, project });
	const found = new Map();
	const tail = [];
	let notes;
	return {
		read(raw) {
			const line = stripVTControlCharacters(raw).trimEnd();
			if (!line) return;
			tail.push(line.slice(0, TAIL_WIDTH));
			if (tail.length > TAIL_LINES) tail.shift();
			const row = log.append(raw);
			if (row?.severity) found.set(row.id, { line, notes: notes = [] });
			else if (/: note: /.test(line) && notes && notes.length < MAX_NOTES) notes.push(line.slice(0, MAX_MESSAGE));
		},
		result() {
			const of = severity => [...log.issues.values()].filter(issue => issue.severity === severity);
			const plain = ({ id, message, source, link }) => {
				const own = link ? undefined : found.get(id);
				return { file: source?.relative, line: source?.line, column: source?.column, message: own ? whole(own.line) : message, notes: own?.notes ?? [] };
			};
			const errors = of('error');
			const warnings = of('warning');
			return {
				errors: errors.slice(0, MAX_ERRORS).map(plain), errorCount: errors.length,
				warnings: warnings.slice(0, MAX_WARNINGS).map(plain), warningCount: warnings.length,
				tail: tail.join('\n'),
			};
		},
	};
}

/** What a build nobody was asked about may know: where the tools are, and what the user set for builds. As `KEPT` in
 * `app/src/workbench/agent_chat/host/build.rs`: what the build prints goes to the provider of the agent. */
const KEPT = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'DEVELOPER_DIR', 'SDKROOT', 'JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'CARGO_HOME', 'RUSTUP_HOME', 'GOPATH', 'GOROOT']);

function bareEnvironment(environment = process.env) {
	return Object.fromEntries(Object.entries(environment).filter(([name, value]) => KEPT.has(name) || process.env[name] !== value));
}

function createHandler(env, { home = require('node:os').homedir() } = {}) {
	const plans = new Map();
	const runs = new Map();

	async function prepare({ action, root, worktree, filter }) {
		root = absolutePath(root);
		worktree = absolutePath(worktree);
		if (!root || !worktree) throw new Error('Unknown request.');
		if (!vscode.workspace.isTrusted) throw new Error('This workspace is not trusted.');
		const { container } = env;
		if (vscode.env?.remoteName || !container || !containsPath(root, container.path)) throw new Error('This folder has no Xcode project that is open here.');
		const testing = action === 'test';
		const only = testing ? names(filter) : [];
		const selection = await ui.resolveSelection(env, { ask: false, allowGeneric: !testing });
		if (!selection || env.container?.path !== container.path) throw new Error('The Xcode project changed. Ask again.');
		if (selection.missing.length) throw new Error(`No ${selection.missing.join(' and ')} is chosen. The user has to choose it in the toolbar first.`);

		const moved = file => path.join(worktree, path.relative(root, file));
		const copy = { kind: container.kind, path: moved(container.path) };
		const marker = path.join(copy.path, container.kind === 'workspace' ? 'contents.xcworkspacedata' : 'project.pbxproj');
		if (!await insideWorkspace(marker, [worktree]) || !await exists(marker)) {
			throw new Error(`The worktree has no ${path.relative(root, container.path)}: it is not in the last commit, for example because a tool makes it. The user can set another command with Build Command for This Task in Manage Chat.`);
		}
		const { scheme, configuration } = selection;
		let { destination } = selection;
		const device = /^(iOS|watchOS|tvOS|visionOS)Device$/.exec(destination.type)?.[1];
		if (device && testing) throw new Error('Tests need a simulator or My Mac. The user has to choose one as the destination in the toolbar.');
		// Whether it compiles does not depend on the device, which may be away.
		if (device) destination = { type: 'generic', id: 'generic-' + device.toLowerCase() };

		// The window's own folder would make both builds wait for each other.
		const derivedDataPath = path.join(derivedDataRoot(home), FOLDER, crypto.createHash('sha256').update(worktree).digest('hex').slice(0, 32));
		const { extra, env: environment } = configuredOptions(env, { ...selection, destination });
		const own = ownArguments(extra, root, worktree);
		const target = { container: copy, scheme, configuration, destination, derivedDataPath };
		const resultBundlePath = testing ? path.join(derivedDataPath, RESULTS) : undefined;
		const argumentsFor = only => testing
			? [...tests.testArgs({ ...target, resultBundlePath, only }).slice(0, -1), ...own, 'test']
			: buildArgs(target, [...own, 'CODE_SIGNING_ALLOWED=NO']);
		const args = argumentsFor(only);
		const file = ui.tool('xcodebuild');
		const line = args => [file === ui.TOOLS.xcodebuild ? 'xcodebuild' : file, ...args].map(quoted).join(' ');
		const cwd = containsPath(root, env.root) ? moved(env.root) : worktree;
		const id = crypto.randomUUID();
		plans.set(id, { args, cwd, environment, worktree, derivedDataPath, resultBundlePath, destination, project: path.basename(container.path, path.extname(container.path)) });
		if (plans.size > MAX_PLANS) plans.delete(plans.keys().next().value);
		// A test that is named changes nothing in what the user allows.
		return { id, command: line(args), grant: line(argumentsFor([])), label: `${scheme} (${configuration}) · ${destinationLabel(destination)}` };
	}

	/** Deletes the build folders of tasks that are gone. */
	async function sweep(parent) {
		for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
			const folder = path.join(parent, entry.name);
			const owner = entry.isDirectory() && await fs.readFile(path.join(folder, OWNER), 'utf8').catch(() => undefined);
			if (owner && !await exists(owner)) await remove(folder);
		}
	}

	async function run({ id, bare }) {
		const plan = plans.get(id);
		plans.delete(id);
		if (!plan) throw new Error('This build is no longer prepared. Ask again.');
		if (!vscode.workspace.isTrusted) throw new Error('This workspace is not trusted.');
		const { worktree, derivedDataPath, resultBundlePath, cwd } = plan;
		const simulator = resultBundlePath && simulatorUse.simulatorId(plan.destination);
		if (simulator && simulatorUse.busy(env, simulator)) throw new Error('The chosen simulator is in use: the user runs an app, tests or a preview on it, which tests would end.');
		const controller = new AbortController();
		const { signal } = controller;
		const use = simulator && simulatorUse.hold(env, simulator);
		runs.set(id, controller);
		env.running.add(controller);
		try {
			await fs.mkdir(derivedDataPath, { recursive: true });
			await fs.writeFile(path.join(derivedDataPath, OWNER), worktree);
			await sweep(path.dirname(derivedDataPath)).catch(error => env.output.appendLine(error.message));
			// xcodebuild refuses to write over the results of the run before.
			if (resultBundlePath) await remove(resultBundlePath);
			await use?.ready(signal);
			const runner = ui.runner(env, signal);
			// Xcode names what is in /private/var and /private/tmp without the first folder.
			const spellings = [worktree, await fs.realpath(worktree)].flatMap(folder => [folder, folder.replace(/^\/private(?=\/(?:var|tmp)\/)/, '')]);
			const roots = [...new Set(spellings)];
			const output = reader({ roots, cwd, project: plan.project });
			const ended = await runner.stream('xcodebuild', plan.args, { cwd, env: bare ? bareEnvironment(plan.environment) : plan.environment, onStdout: output.read, onStderr: output.read });
			if (ended.aborted || signal.aborted) return { aborted: true };
			const result = { ok: ended.code === 0, ...output.result() };
			const cases = resultBundlePath && await exists(resultBundlePath) ? await results(runner, resultBundlePath) : [];
			if (!cases.length) return result;
			const count = kind => cases.filter(item => item.result === kind).length;
			const failed = cases.filter(item => item.result === 'failed' || item.result === 'errored');
			const inside = file => {
				const root = file && roots.find(folder => containsPath(folder, file));
				return root && path.relative(root, file);
			};
			const failures = failed.slice(0, MAX_FAILURES).map(({ id, messages }) => ({
				id, messages: messages.slice(0, 5).map(({ text, file, line }) => ({ text: text.slice(0, MAX_MESSAGE), file: inside(file), line })),
			}));
			// xcodebuild also prints a failed check as an error.
			return { ...result, errors: [], errorCount: 0, tests: { passed: count('passed'), failed: failed.length, skipped: count('skipped'), failures } };
		} finally {
			use?.dispose();
			runs.delete(id);
			env.running.delete(controller);
			if (resultBundlePath) await remove(resultBundlePath).catch(() => {});
		}
	}

	async function results(runner, file) {
		const { stdout } = await runner.capture('xcrun', tests.resultArgs(file), {});
		try {
			return tests.parseResults(stdout);
		} catch {
			return [];
		}
	}

	/** The project of this window and the chosen simulator. */
	async function state() {
		const { container } = env;
		if (!container || !vscode.workspace.isTrusted) return {};
		const { destination } = ui.currentSelection(env);
		const udid = simulatorUse.simulatorId(destination);
		if (!udid) return { container: container.path };
		const { code, stdout } = await ui.runner(env).capture('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], {});
		const device = code === 0 ? parseDevices(stdout).find(item => item.udid.toUpperCase() === udid && item.state === 'Booted') : undefined;
		return { container: container.path, simulator: { udid: device?.udid ?? udid, name: device?.name ?? destinationLabel(destination), booted: !!device } };
	}

	function cancel({ id }) {
		plans.delete(id);
		runs.get(id)?.abort();
		return {};
	}

	const handlers = { prepare, run, state, cancel };
	return async request => {
		const handler = Object.hasOwn(handlers, request?.type) ? handlers[request.type] : undefined;
		if (!handler) return { error: 'Unknown request.' };
		try {
			return await handler(request);
		} catch (error) {
			return { error: error.message };
		}
	};
}

module.exports = { createHandler };
