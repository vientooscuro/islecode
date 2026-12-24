'use strict';
// The "Xcode Tests" controller: discovery by `xcodebuild -enumerate-tests`, runs with a result bundle, failures
// and coverage read from it. The parsing is in lib/tests.js and lib/coverage.js.
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const exec = require('./lib/exec');
const tests = require('./lib/tests');
const coverage = require('./lib/coverage');
const diagnostics = require('./lib/diagnostics');
const simulatorUse = require('./lib/simulator-use');
const { Background } = require('./lib/background');
const ui = require('./ui');

const KEEP_BUNDLES = 3;
const SOURCE_LIMIT = 2000;
const tags = { target: [{ id: 'target' }], class: [{ id: 'suite' }], test: [{ id: 'test' }], argument: [{ id: 'argument' }] };

function enabled() {
	return vscode.workspace.getConfiguration('rscode.xcode').get('tests') !== false;
}

function register(env) {
	let project;
	const apply = () => {
		const visible = !!env.container && enabled();
		const name = visible ? path.parse(env.container.path).name.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 255) : undefined;
		if (name !== project) {
			project = name;
			void vscode.commands.executeCommand('setContext', 'rscode.xcode.testProject', project);
		}
		if (visible === !!env.tests) return env.tests?.selectionChanged();
		env.tests?.dispose();
		env.tests = visible ? createController(env) : undefined;
		env.testsChanged?.fire(visible);
	};
	env.updateTests = apply;
	apply();
	// The workbench tells whether the Testing view shows.
	const visibility = vscode.commands.registerCommand('_isle.xcode.testsVisible', visible => {
		env.testsVisible = visible === true;
		if (env.testsVisible) env.tests?.raise();
	});
	const destination = env.destinationChanged?.event(apply);
	return [
		vscode.workspace.onDidChangeConfiguration(event => {
			if (['rscode.xcode.tests', 'rscode.xcode.testPlan', 'sweetpad.build'].some(key => event.affectsConfiguration(key))) return apply();
		}),
		visibility,
		{ dispose() { destination?.dispose(); env.updateTests = undefined; env.tests?.dispose(); } },
	];
}

async function chooseTestPlan(env, selection, runner, ask, signal, acceptChoice) {
	const configured = vscode.workspace.getConfiguration('rscode.xcode').get('testPlan');
	if (configured) {
		return configured;
	}
	const listed = await runner.capture('xcodebuild', tests.showTestPlansArgs({ container: env.container, ...selection }), { cwd: env.root });
	const plans = listed.code === 0 ? tests.parseTestPlans(listed.stdout) : [];
	const remembered = env.context.workspaceState.get('rscode.xcode.testPlan');
	if (plans.includes(remembered)) {
		return remembered;
	}
	if (!ask || plans.length < 2) return undefined;
	if (signal.aborted) return null;
	const cancelled = new vscode.EventEmitter();
	const token = { get isCancellationRequested() { return signal.aborted; }, onCancellationRequested: cancelled.event };
	const cancel = () => cancelled.fire();
	signal.addEventListener('abort', cancel, { once: true });
	let plan;
	try {
		plan = await vscode.window.showQuickPick(plans, { title: 'Choose Test Plan' }, token);
	} finally {
		signal.removeEventListener('abort', cancel);
		cancelled.dispose();
	}
	if (!plan || !acceptChoice({ plan })) return null;
	await env.context.workspaceState.update('rscode.xcode.testPlan', plan);
	return plan;
}

function discoveryTarget(env) {
	const { scheme, configuration, destination } = ui.currentSelection(env);
	const plan = vscode.workspace.getConfiguration('rscode.xcode').get('testPlan') || env.context.workspaceState.get('rscode.xcode.testPlan');
	return { path: env.container?.path, scheme, configuration, type: destination?.type, id: destination?.id, plan, derivedDataPath: ui.derivedDataPath(env) };
}

function matches(target, current, picked = {}) {
	return Object.keys(target).every(key => target[key] === current[key] || (Object.hasOwn(picked, key) && picked[key] === current[key]));
}

// A picker can change its own request's selection. An unrelated settings change cannot redirect a pending build.
function selectionRequest(env, target, signal, picked = {}) {
	const current = () => !signal.aborted && matches(target, discoveryTarget(env), picked);
	const acceptChoice = ({ scheme, configuration, destination, plan }) => {
		if (!current()) return false;
		if (scheme) picked.scheme = scheme;
		if (configuration !== undefined) picked.configuration = configuration;
		if (destination) Object.assign(picked, { id: destination.id, type: destination.type });
		if (plan) picked.plan = plan;
		return true;
	};
	return { current, acceptChoice };
}

function createController(env) {
	const controller = vscode.tests.createTestController('rscode.xcode.tests', 'Xcode Tests');
	const argumentsOf = new WeakMap();
	const reportPaths = new WeakMap();
	let bundleFolder;

	const base = () => ({ container: env.container });
	const lifetime = new AbortController();
	const runs = new Set();
	let observed = discoveryTarget(env);
	let active, deferred, retry;
	let selectionVersion = 0;

	/** `awaited`: a test run needs the new tree. */
	function selectionChanged(awaited = false) {
		const next = discoveryTarget(env);
		if (lifetime.signal.aborted || matches(observed, next)) return;
		observed = next;
		for (const run of runs) if (!run.current()) run.abort();
		if (controller.items.size) {
			controller.invalidateTestResults?.([...controller.items].map(([, item]) => item));
			controller.items.replace([]);
		}
		if (active && !active.stale && matches(active.target, next, active.picked)) return;
		selectionVersion++;
		if (active) {
			// A late picker can see its original destination again after a round trip.
			active.stale = true;
			active.cancellation.abort();
		}
		deferred = undefined;
		return Promise.resolve(discover({ ask: false, build: false, awaited })).catch(error => env.output.appendLine('Test discovery: ' + error.message));
	}

	// Coalesce repeated root expansions and let a manual refresh upgrade a pending lookup.
	// A root resolution must finish even if the user keeps a debug session open for hours.
	function discover(options, token) {
		if (!vscode.workspace.isTrusted || !env.container || lifetime.signal.aborted || token?.isCancellationRequested) return;
		const target = discoveryTarget(env);
		// Nobody waits for an automatic lookup while the Testing view is closed. Opening the view raises it.
		const quiet = !options.ask && !options.build && !options.awaited && !env.testsVisible;
		const lookup = { target, build: options.build, picked: {}, background: new Background() };
		if (!quiet) void lookup.background.raise();
		const current = () => !lookup.stale && matches(target, discoveryTarget(env));
		if (active) {
			if (!quiet) void active.background.raise();
			if (active.stale || !matches(active.target, target) || (options.build && !active.build)) {
				const queuedAt = selectionVersion;
				return active.promise.then(() => queuedAt === selectionVersion && current() ? discover(options, token) : undefined);
			}
			return active.promise;
		}
		clearTimeout(retry);
		const preferred = simulatorUse.simulatorId(target);
		if (deferred?.options.build && matches(deferred.target, target) && !deferred.token?.isCancellationRequested && !options.build) {
			({ options, token } = deferred);
		}
		deferred = undefined;
		const defer = id => {
			if (!lifetime.signal.aborted && !token?.isCancellationRequested && current()) deferred = { id, target, options, token };
		};
		if (simulatorUse.busy(env, preferred)) return defer(preferred);
		const cancellation = new AbortController();
		lookup.cancellation = cancellation;
		const listener = token?.onCancellationRequested(() => cancellation.abort());
		let signal;
		const promise = ui.withProgress(env, 'Xcode: discovering tests', async progress => {
			signal = ui.buildSignal(env, progress, lifetime.signal, cancellation.signal);
			if (!signal.aborted && current()) await discoverTests(options, signal, defer, target, lookup, current);
		}, { quiet }).catch(error => {
			if (!signal?.aborted && current()) throw error;
		}).finally(() => {
			listener?.dispose();
			active = undefined;
		});
		lookup.promise = promise;
		active = lookup;
		return promise;
	}

	function simulatorIdle(id) {
		if (deferred?.id !== id || lifetime.signal.aborted) return;
		// A restart ends the old session before requesting a new one. Let the next launch
		// reclaim its simulator before resuming the deferred lookup.
		clearTimeout(retry);
		retry = setTimeout(() => {
			if (deferred?.id !== id) return;
			const { options, token, target } = deferred;
			deferred = undefined;
			// A manual build request belonged to the destination selected at the time.
			const retryOptions = matches(target, discoveryTarget(env)) ? options : { ask: false, build: false };
			Promise.resolve(discover(retryOptions, token)).catch(error => env.output.appendLine(`Test discovery: ${error.message}`));
		}, 750).unref();
	}

	async function discoverTests({ ask, build }, signal, defer, request, { picked, background }, current) {
		const { acceptChoice } = selectionRequest(env, request, signal, picked);
		const selection = await ui.resolveSelection(env, { ask, signal, background, acceptChoice });
		if (signal.aborted || !selection || selection.missing.length > 0) return;
		const selected = discoveryTarget(env);
		if (!matches(request, selected, picked)) return;
		Object.assign(request, selected);
		const id = simulatorUse.simulatorId(selection.destination);
		if (simulatorUse.busy(env, id)) return defer(id);
		const launch = async run => {
			signal.throwIfAborted();
			if (!current()) return;
			const result = await simulatorUse.discover(env, id, run, defer, background);
			signal.throwIfAborted();
			if (current()) return result;
		};
		const runner = ui.runner(env, signal, current, background);
		const testPlan = await chooseTestPlan(env, selection, runner, ask, signal, acceptChoice);
		const planned = discoveryTarget(env);
		if (testPlan === null || signal.aborted || !matches(request, planned, picked)) return;
		request.plan = planned.plan;
		if (current()) observed = planned;
		const folder = await fs.promises.mkdtemp(path.join(require('node:os').tmpdir(), 'rscode-xcode-'));
		try {
			const output = path.join(folder, 'tests.json');
			const target = { ...base(), ...selection, testPlan, derivedDataPath: ui.derivedDataPath(env) };
			const enumerate = async () => {
				await fs.promises.rm(output, { force: true });
				const result = await launch(() => runner.capture('xcodebuild', tests.enumerateArgs({ ...target, output }), { cwd: env.root }));
				if (!result || result.aborted) return;
				return fs.existsSync(output) ? tests.parseEnumeration(await fs.promises.readFile(output, 'utf8')) : { errors: [result.stderr.trim().split('\n').at(-1) || `xcodebuild exited ${result.code}`], targets: [] };
			};
			let found = await enumerate();
			if (!found || !current()) return;
			if (found.errors.length > 0 && build) {
				env.output.show(true);
				const built = await launch(() => runner.stream('xcodebuild', tests.buildForTestingArgs(target), {
					cwd: env.root, onStdout: line => env.output.appendLine(line), onStderr: line => env.output.appendLine(line),
					report: require('./lib/xcodebuild').report('build-for-testing', target),
				}));
				if (!built || built.aborted) return;
				if (built.code === 0) {
					found = await enumerate();
					if (!found) return;
				}
			}
			if (signal.aborted || !current()) return;
			if (found.errors.length > 0) {
				env.output.appendLine(`Test discovery: ${found.errors.join('; ')}`);
				if (ask) {
					vscode.window.showWarningMessage('Xcode could not list the tests. Build the scheme for testing and refresh. See the Xcode output.');
				}
			}
			await show(tests.flatten(found), signal, current);
		} finally {
			await fs.promises.rm(folder, { recursive: true, force: true });
		}
	}

	async function show(flat, signal, current, append = false) {
		// TestItem.uri is immutable. Resolve locations before publishing a new test tree.
		const locations = flat.length ? await locate(flat.map(entry => entry.id), signal) : {};
		if (signal.aborted || !current()) return;
		const itemById = new Map();
		const roots = [];
		for (const entry of flat) {
			const children = entry.parent ? itemById.get(entry.parent).children : controller.items;
			const existing = append && children.get(entry.id);
			if (existing) {
				itemById.set(entry.id, existing);
				continue;
			}
			const where = locations[entry.id];
			const item = controller.createTestItem(entry.id, entry.label, where && vscode.Uri.file(where.path));
			if (where) item.range = new vscode.Range(where.line - 1, 0, where.line - 1, 0);
			if (entry.disabled) {
				item.description = 'Skipped by the test plan';
			}
			item.tags = tags[entry.kind];
			itemById.set(entry.id, item);
			if (entry.parent || append) children.add(item);
			else roots.push(item);
		}
		if (!append) controller.items.replace(roots);
		return itemById;
	}

	// The enumeration carries no locations: find the declarations in the Swift sources, once per discovery.
	async function locate(ids, signal) {
		const files = await vscode.workspace.findFiles('**/*.swift', '**/{.build,Pods,Carthage,DerivedData,SourcePackages,node_modules}/**', SOURCE_LIMIT);
		const sources = [];
		for (const file of files) {
			if (signal.aborted) return;
			// A generated source can disappear between enumeration and lookup.
			const bytes = await vscode.workspace.fs.readFile(file).then(data => data, () => undefined);
			if (!bytes) continue;
			const text = Buffer.from(bytes).toString('utf8');
			if (/import\s+(XCTest|Testing)\b/.test(text)) {
				sources.push({ path: file.fsPath, text });
			}
		}
		if (signal.aborted) return;
		return tests.locate(sources, ids);
	}

	async function resultFolder() {
		bundleFolder ??= path.join(env.context.globalStorageUri.fsPath, 'xcresult');
		await fs.promises.mkdir(bundleFolder, { recursive: true });
		const old = (await fs.promises.readdir(bundleFolder)).sort().slice(0, -(KEEP_BUNDLES - 1));
		await Promise.all(old.map(name => fs.promises.rm(path.join(bundleFolder, name), { recursive: true, force: true })));
		return bundleFolder;
	}

	// Only collapse a complete subtree to its -only-testing selector. Argument rows are results of
	// their function, and cannot be selected separately by xcodebuild.
	function runItems(request) {
		const include = request.include && new Set(request.include.map(item => argumentsOf.get(item) ?? item));
		const exclude = new Set(request.exclude);
		const only = [], leaves = [], unbuilt = [];
		const visit = (item, selected) => {
			if (exclude.has(item)) return false;
			selected ||= include?.has(item);
			if (item.tags[0]?.id === 'test') {
				if (!selected) return false;
				leaves.push(item);
				only.push(item.id);
				return true;
			}
			// Enumeration can publish a target before its first build. Keep its
			// explicit selector even though no function IDs are available yet.
			if (selected && !item.children.size) {
				unbuilt.push(item);
				only.push(item.id);
				return true;
			}
			const start = only.length;
			let complete = selected && item.children.size > 0;
			item.children.forEach(child => {
				if (!visit(child, selected)) complete = false;
			});
			if (complete) {
				only.length = start;
				only.push(item.id);
			}
			return complete;
		};
		controller.items.forEach(item => visit(item, !include));
		const all = !include && !exclude.size;
		return { only: all ? [] : only, leaves, unbuilt, all };
	}

	async function run(request, token, withCoverage, debugging = false) {
		if (!env.container || lifetime.signal.aborted || token.isCancellationRequested) return;
		if (!matches(observed, discoveryTarget(env))) {
			await selectionChanged();
			return;
		}
		let { leaves, only, all, unbuilt } = runItems(request);
		if (!all && !only.length) return;
		const testRun = controller.createTestRun(request);
		const controllerAbort = new AbortController();
		env.running.add(controllerAbort);
		const abort = () => controllerAbort.abort();
		const { signal } = controllerAbort;
		const initial = discoveryTarget(env);
		const { current, acceptChoice } = selectionRequest(env, initial, signal);
		const pending = { current, abort };
		runs.add(pending);
		const cancel = token.onCancellationRequested(abort);
		const cancelRun = testRun.token?.onCancellationRequested(abort);
		lifetime.signal.addEventListener('abort', abort, { once: true });
		let debugSession, use;
		try {
			if (testRun.token?.isCancellationRequested || !current()) return;
			if (!(await ui.requireTrust())) {
				leaves.forEach(item => testRun.errored(item, new vscode.TestMessage('The workspace is not trusted.')));
				return;
			}
			if (!current()) return;
			const selection = await ui.resolveSelection(env, { ask: true, signal, acceptChoice });
			if (!current()) return;
			if (!selection || selection.missing.length > 0) {
				leaves.forEach(item => testRun.skipped(item));
				return;
			}
			const runner = ui.runner(env, signal, current);
			const testPlan = await chooseTestPlan(env, selection, runner, true, signal, acceptChoice);
			if (!current() || testPlan === null) return;
			const chosen = discoveryTarget(env);
			if (!matches(initial, chosen)) {
				// A plan picked for this request can have an entirely different tree.
				// Rebind to its items before publishing any queued or running states.
				Object.assign(initial, chosen);
				if (!matches(observed, chosen)) await selectionChanged(true);
				else if (active) await discover({ ask: false, build: false, awaited: true });
				if (!current()) return;
				const fresh = runItems({});
				if (all) {
					({ leaves, unbuilt } = fresh);
				} else {
					// A compressed suite selector from A must not include new tests in B.
					const ids = new Set(leaves.map(item => item.id));
					const groups = unbuilt.map(item => item.id);
					const selected = item => ids.has(item.id) || groups.some(id => item.id === id || item.id.startsWith(id + '/'));
					leaves = fresh.leaves.filter(selected);
					unbuilt = fresh.unbuilt.filter(selected);
					only = [...leaves, ...unbuilt].map(item => item.id);
					if (!only.length) {
						testRun.appendOutput('No selected tests were found in the chosen test plan.\r\n');
						return;
					}
				}
			}
			leaves.forEach(item => testRun.enqueued(item));
			const resultBundlePath = path.join(await resultFolder(), `${new Date().toISOString().replace(/[-:.]/g, '')}.xcresult`);
			if (!current()) return;
			leaves.forEach(item => testRun.started(item));
			const scheme = require('./diagnostics-commands').current();
			const invalid = diagnostics.validate(scheme);
			if (invalid) {
				throw new Error(invalid);
			}
			const environment = diagnostics.prefixed(diagnostics.launchEnvironment(scheme), 'TEST_RUNNER_');
			const target = { ...base(), ...selection, testPlan };
			let args = diagnostics.withFlags(tests.testArgs({ ...target, coverage: withCoverage, only, resultBundlePath, derivedDataPath: ui.derivedDataPath(env) }), diagnostics.buildFlags(scheme));
			if (debugging) {
				debugSession = await require('./test-debug').prepare({ env, runner, selection, testPlan, args, signal, output: line => testRun.appendOutput(`${line}\r\n`) });
				args = debugSession.args;
			} else {
				use = simulatorUse.hold(env, simulatorUse.simulatorId(selection.destination));
				await use.ready(signal);
			}
			if (!current()) return;
			// xcodebuild refuses to write over the result bundle of the attempt before.
			const clear = () => fs.promises.rm(resultBundlePath, { recursive: true, force: true });
			const finished = await ui.waitForBuilds(env, options => ui.runBuild(env, args, options, current), {
				cwd: env.root,
				...(Object.keys(environment).length > 0 ? { env: { ...process.env, ...environment } } : {}),
				signal,
				report: require('./lib/xcodebuild').report('test', target),
				onStdout: line => testRun.appendOutput(`${line}\r\n`),
				onStderr: line => testRun.appendOutput(`${line}\r\n`),
			}, clear);
			if (finished.aborted || !current()) {
				return;
			}
			debugSession?.check();
			if (!fs.existsSync(resultBundlePath)) {
				leaves.forEach(item => testRun.errored(item, new vscode.TestMessage('The build failed before the tests ran. See the test output.')));
				return;
			}
			const reportData = await runner.capture('xcrun', tests.resultArgs(resultBundlePath), {});
			if (!current()) return;
			const results = tests.parseResults(reportData.stdout);
			if (all || unbuilt.length) {
				// The actual bundle can be the first source of function IDs. Append
				// them without discarding unrelated targets or marking them skipped.
				const known = new Set(leaves.map(item => item.id));
				const missing = results.filter(result => !known.has(result.id) && (all || unbuilt.some(item => result.id.startsWith(item.id + '/'))));
				if (missing.length) {
					const items = await show(tests.itemsFromResults(missing), signal, current, true);
					if (!current()) return;
					for (const item of items.values()) if (item.tags[0]?.id === 'test') leaves.push(item);
				}
			}
			report(testRun, leaves, results);
			if (withCoverage) {
				await addCoverage(testRun, resultBundlePath, runner);
			}
		} catch (error) {
			if (current()) leaves.forEach(item => testRun.errored(item, new vscode.TestMessage(error.message)));
		} finally {
			use?.dispose();
			cancel?.dispose();
			cancelRun?.dispose();
			runs.delete(pending);
			lifetime.signal.removeEventListener('abort', abort);
			env.running.delete(controllerAbort);
			try {
				await debugSession?.stop();
			} finally {
				testRun.end();
			}
		}
	}

	function message(entry) {
		const diff = tests.splitEqualFailure(entry.text);
		const result = diff ? vscode.TestMessage.diff(entry.text, diff.expected, diff.actual) : new vscode.TestMessage(entry.text);
		if (entry.file) {
			result.location = new vscode.Location(vscode.Uri.file(entry.file), new vscode.Position(Math.max((entry.line ?? 1) - 1, 0), 0));
		}
		return result;
	}

	function report(testRun, leaves, results) {
		const byId = new Map(results.map(result => [result.id, result]));
		for (const item of leaves) {
			const result = byId.get(item.id);
			const ms = result?.duration === undefined ? undefined : result.duration * 1000;
			switch (result?.result) {
				case 'passed':
					testRun.passed(item, ms);
					break;
				case 'failed':
					testRun.failed(item, result.messages.length > 0 ? result.messages.map(message) : [new vscode.TestMessage('The test failed.')], ms);
					break;
				case 'errored':
					testRun.errored(item, new vscode.TestMessage('The test errored.'), ms);
					break;
				default:
					testRun.skipped(item);
			}
			// A parameterized test reports each argument as a child. Discard any from an earlier run.
			if (item.children.size) item.children.replace([]);
			for (const argument of result?.arguments ?? []) {
				const child = controller.createTestItem(`${item.id}#${argument.name}`, argument.name);
				child.tags = tags.argument;
				argumentsOf.set(child, item);
				item.children.add(child);
				const argMs = argument.duration === undefined ? undefined : argument.duration * 1000;
				if (argument.result === 'passed') testRun.passed(child, argMs);
				else if (argument.result === 'skipped') testRun.skipped(child);
				else testRun.failed(child, argument.messages?.map(message) ?? new vscode.TestMessage('The argument failed.'), argMs);
			}
		}
	}

	async function addCoverage(testRun, bundle, runner) {
		const report = await runner.capture('xcrun', coverage.reportArgs(bundle), {});
		if (report.code !== 0) {
			return;
		}
		for (const file of coverage.parseReport(report.stdout)) {
			const detail = new vscode.FileCoverage(vscode.Uri.file(file.path), new vscode.TestCoverageCount(file.covered, file.total));
			reportPaths.set(detail, { bundle, path: file.path });
			testRun.addCoverage(detail);
		}
	}

	controller.resolveHandler = item => (item ? undefined : discover({ ask: false, build: false }));
	controller.refreshHandler = token => discover({ ask: true, build: true }, token);
	const runProfile = controller.createRunProfile('Run', vscode.TestRunProfileKind.Run, (request, token) => run(request, token, false), true);
	controller.createRunProfile('Debug', vscode.TestRunProfileKind.Debug, (request, token) => run(request, token, false, true), false);
	const coverageProfile = controller.createRunProfile('Coverage', vscode.TestRunProfileKind.Coverage, (request, token) => run(request, token, true), false);
	coverageProfile.loadDetailedCoverage = async (_testRun, fileCoverage, token) => {
		const source = reportPaths.get(fileCoverage);
		if (!source) {
			return [];
		}
		const abort = new AbortController();
		token.onCancellationRequested(() => abort.abort());
		const result = await exec.capture(ui.tool('xcrun'), coverage.fileArgs(source.bundle, source.path), { signal: abort.signal });
		return result.code === 0 ? coverage.parseFileLines(result.stdout).map(line => new vscode.StatementCoverage(line.count, new vscode.Position(line.line - 1, 0))) : [];
	};

	return {
		dispose() {
			if (lifetime.signal.aborted) return;
			lifetime.abort();
			clearTimeout(retry);
			deferred = undefined;
			controller.dispose();
		},
		simulatorIdle,
		selectionChanged,
		raise: () => active?.background.raise(),
		// The Test command: every test through the Run profile.
		runAll: () => run(new vscode.TestRunRequest(undefined, undefined, runProfile), new vscode.CancellationTokenSource().token, false),
		discover,
	};
}

module.exports = { register };
