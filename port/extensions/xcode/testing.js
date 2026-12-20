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
const ui = require('./ui');

const KEEP_BUNDLES = 3;
const SOURCE_LIMIT = 2000;

function enabled() {
	return vscode.workspace.getConfiguration('rscode.xcode').get('tests') !== false;
}

function register(env) {
	const apply = () => {
		const visible = !!env.container && enabled();
		if (visible === !!env.tests) return;
		env.tests?.dispose();
		env.tests = visible ? createController(env) : undefined;
		env.testsChanged?.fire(visible);
	};
	env.updateTests = apply;
	apply();
	return [
		vscode.workspace.onDidChangeConfiguration(event => event.affectsConfiguration('rscode.xcode.tests') && apply()),
		{ dispose() { env.updateTests = undefined; env.tests?.dispose(); } },
	];
}

async function chooseTestPlan(env, selection, runner, ask, acceptChoice = () => true) {
	const configured = vscode.workspace.getConfiguration('rscode.xcode').get('testPlan');
	if (configured) {
		return configured;
	}
	const listed = await runner.capture('xcodebuild', tests.showTestPlansArgs({ container: env.container, ...selection }), { cwd: env.root });
	const plans = listed.code === 0 ? tests.parseTestPlans(listed.stdout) : [];
	const remembered = env.context.workspaceState.get('rscode.xcode.testPlan');
	if (plans.length < 2) {
		return undefined;
	}
	if (plans.includes(remembered)) {
		return remembered;
	}
	const plan = ask ? await vscode.window.showQuickPick(plans, { title: 'Choose Test Plan' }) : undefined;
	if (plan && acceptChoice({ plan })) {
		await env.context.workspaceState.update('rscode.xcode.testPlan', plan);
	}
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

function createController(env) {
	const controller = vscode.tests.createTestController('rscode.xcode.tests', 'Xcode Tests');
	const itemById = new Map();
	const reportPaths = new WeakMap();
	let bundleFolder;

	const base = () => ({ container: env.container });
	const lifetime = new AbortController();
	let active, deferred, retry;

	// Coalesce repeated root expansions and let a manual refresh upgrade a pending lookup.
	// A root resolution must finish even if the user keeps a debug session open for hours.
	function discover(options, token) {
		if (!vscode.workspace.isTrusted || !env.container || lifetime.signal.aborted || token?.isCancellationRequested) return;
		const target = discoveryTarget(env);
		const current = () => matches(target, discoveryTarget(env));
		if (active) {
			if (!matches(active.target, target) || (options.build && !active.build)) {
				return active.promise.then(() => current() ? discover(options, token) : undefined);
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
		const listener = token?.onCancellationRequested(() => cancellation.abort());
		let signal;
		const promise = ui.withProgress(env, 'Xcode: discovering tests', async progress => {
			signal = AbortSignal.any([progress, lifetime.signal, cancellation.signal]);
			if (!signal.aborted && current()) await discoverTests(options, signal, defer, target, current);
		}).catch(error => {
			if (!signal?.aborted && current()) throw error;
		}).finally(() => {
			listener?.dispose();
			active = undefined;
		});
		active = { promise, target, build: options.build };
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

	async function discoverTests({ ask, build }, signal, defer, request, current) {
		// Only changes made by this request's own pickers can follow it into a build.
		const picked = {};
		const acceptChoice = ({ scheme, destination, plan }) => {
			if (signal.aborted || !matches(request, discoveryTarget(env), picked)) return false;
			if (scheme) picked.scheme = scheme;
			if (destination) Object.assign(picked, { id: destination.id, type: destination.type });
			if (plan) picked.plan = plan;
			return true;
		};
		const selection = await ui.resolveSelection(env, { ask, signal, acceptChoice });
		if (signal.aborted || !selection || selection.missing.length > 0) return;
		const selected = discoveryTarget(env);
		if (!matches(request, selected, picked)) return;
		Object.assign(request, selected);
		const id = simulatorUse.simulatorId(selection.destination);
		if (simulatorUse.busy(env, id)) return defer(id);
		const launch = async run => {
			signal.throwIfAborted();
			if (!current()) return;
			const result = await simulatorUse.discover(env, id, run, defer);
			signal.throwIfAborted();
			if (current()) return result;
		};
		const runner = ui.runner(env, signal, current);
		const testPlan = await chooseTestPlan(env, selection, runner, ask, acceptChoice);
		const planned = discoveryTarget(env);
		if (signal.aborted || !matches(request, planned, picked)) return;
		request.plan = planned.plan;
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
				const built = await launch(() => runner.stream('xcodebuild', [...require('./lib/xcodebuild').selectionArgs({ ...base(), ...selection }), ...(target.derivedDataPath ? ['-derivedDataPath', target.derivedDataPath] : []), 'build-for-testing'], { cwd: env.root, onStdout: line => env.output.appendLine(line), onStderr: line => env.output.appendLine(line), report: require('./lib/xcodebuild').report('build-for-testing', target) }));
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

	async function show(flat, signal, current) {
		// TestItem.uri is immutable. Resolve locations before publishing a new test tree.
		const locations = flat.length ? await locate(flat.map(entry => entry.id), signal) : {};
		if (signal.aborted || !current()) return;
		controller.items.replace([]);
		itemById.clear();
		for (const entry of flat) {
			const where = locations[entry.id];
			const item = controller.createTestItem(entry.id, entry.label, where && vscode.Uri.file(where.path));
			if (where) item.range = new vscode.Range(where.line - 1, 0, where.line - 1, 0);
			if (entry.disabled) {
				item.description = 'Skipped by the test plan';
			}
			itemById.set(entry.id, item);
			(entry.parent ? itemById.get(entry.parent).children : controller.items).add(item);
		}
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

	async function run(request, token, withCoverage, debugging = false) {
		if (lifetime.signal.aborted || token.isCancellationRequested) return;
		const testRun = controller.createTestRun(request);
		const controllerAbort = new AbortController();
		env.running.add(controllerAbort);
		const abort = () => controllerAbort.abort();
		const cancel = token.onCancellationRequested(abort);
		lifetime.signal.addEventListener('abort', abort, { once: true });
		const excluded = new Set((request.exclude ?? []).map(item => item.id));
		const included = (request.include ?? []).map(item => item.id).filter(id => !excluded.has(id));
		const leaves = [];
		const collect = item => (item.children.size === 0 ? leaves.push(item) : item.children.forEach(collect));
		(request.include ?? [...controller.items].map(([, item]) => item)).filter(item => !excluded.has(item.id)).forEach(collect);
		leaves.forEach(item => testRun.enqueued(item));
		let debugSession, use;
		try {
			if (!(await ui.requireTrust())) {
				leaves.forEach(item => testRun.errored(item, new vscode.TestMessage('The workspace is not trusted.')));
				return;
			}
			const selection = await ui.resolveSelection(env, { ask: true, signal: controllerAbort.signal });
			if (!selection || selection.missing.length > 0) {
				leaves.forEach(item => testRun.skipped(item));
				return;
			}
			const runner = ui.runner(env, controllerAbort.signal);
			const testPlan = await chooseTestPlan(env, selection, runner, true);
			const resultBundlePath = path.join(await resultFolder(), `${new Date().toISOString().replace(/[-:.]/g, '')}.xcresult`);
			leaves.forEach(item => testRun.started(item));
			const scheme = require('./diagnostics-commands').current();
			const invalid = diagnostics.validate(scheme);
			if (invalid) {
				throw new Error(invalid);
			}
			const environment = diagnostics.prefixed(diagnostics.launchEnvironment(scheme), 'TEST_RUNNER_');
			let args = diagnostics.withFlags(tests.testArgs({ ...base(), ...selection, testPlan, coverage: withCoverage, only: included, resultBundlePath, derivedDataPath: ui.derivedDataPath(env) }), diagnostics.buildFlags(scheme));
			if (debugging) {
				debugSession = await require('./test-debug').prepare({ env, runner, selection, testPlan, args, signal: controllerAbort.signal, output: line => testRun.appendOutput(`${line}\r\n`) });
				args = debugSession.args;
			} else {
				use = simulatorUse.hold(env, simulatorUse.simulatorId(selection.destination));
				await use.ready(controllerAbort.signal);
			}
			// xcodebuild refuses to write over the result bundle of the attempt before.
			const clear = () => fs.promises.rm(resultBundlePath, { recursive: true, force: true });
			const finished = await ui.waitForBuilds(env, options => exec.run(ui.tool('xcodebuild'), args, options), {
				cwd: env.root,
				...(Object.keys(environment).length > 0 ? { env: { ...process.env, ...environment } } : {}),
				signal: controllerAbort.signal,
				report: require('./lib/xcodebuild').report('test', { ...base(), ...selection }),
				onStdout: line => testRun.appendOutput(`${line}\r\n`),
				onStderr: line => testRun.appendOutput(`${line}\r\n`),
			}, clear);
			if (finished.aborted) {
				return;
			}
			debugSession?.check();
			if (!fs.existsSync(resultBundlePath)) {
				leaves.forEach(item => testRun.errored(item, new vscode.TestMessage('The build failed before the tests ran. See the test output.')));
				return;
			}
			const results = tests.parseResults((await runner.capture('xcrun', tests.resultArgs(resultBundlePath), {})).stdout);
			report(testRun, leaves, results);
			if (withCoverage) {
				await addCoverage(testRun, resultBundlePath, runner);
			}
		} catch (error) {
			if (!controllerAbort.signal.aborted) leaves.forEach(item => testRun.errored(item, new vscode.TestMessage(error.message)));
		} finally {
			use?.dispose();
			cancel?.dispose();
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
			// A parameterized test reports each argument as a child.
			for (const argument of result?.arguments ?? []) {
				const child = controller.createTestItem(`${item.id}#${argument.name}`, argument.name);
				item.children.add(child);
				const argMs = argument.duration * 1000;
				argument.result === 'passed' ? testRun.passed(child, argMs) : argument.result === 'skipped' ? testRun.skipped(child) : testRun.failed(child, new vscode.TestMessage('The argument failed.'), argMs);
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
		// The Test command: every test through the Run profile.
		runAll: () => run(new vscode.TestRunRequest(undefined, undefined, runProfile), new vscode.CancellationTokenSource().token, false),
		discover,
	};
}

module.exports = { register };
