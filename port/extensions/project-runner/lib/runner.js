'use strict';

const { join, relative } = require('node:path');
const { cancelled, failure, until, EDIT_SCHEME, SEND_TO_AGENT } = require('./errors');
const projects = require('./projects');
const tools = require('./tools');
const { runTask, TYPE } = require('./tasks');

const BUILDING = 'rscode.projects.building';
const PROJECT = 'project';

const quoted = word => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

function createRunner(vscode, context, deps = {}) {
	const fs = deps.fs ?? require('./fs');
	const platform = deps.platform ?? process.platform;
	const which = deps.which ?? ((command, cwd) => tools.which(fs, command, cwd, { platform }));
	const capture = deps.capture ?? tools.capture;
	const state = context.workspaceState;
	const preparing = new Set();
	/** The last Run of each project folder, until its program has ended. */
	const programs = new Map();
	let current;
	let tail = Promise.resolve();

	const building = value => vscode.commands.executeCommand('setContext', BUILDING, value);

	/** What Stop cancels, from the first await of a start until its program runs. The answer lets go of it. */
	function hold(controller) {
		preparing.add(controller);
		if (preparing.size === 1) void building(true);
		return () => {
			if (preparing.delete(controller) && !preparing.size) void building(false);
		};
	}

	async function prepare(controller, work) {
		const release = hold(controller);
		try {
			return await work();
		} finally {
			release();
		}
	}

	function alive(signal) {
		if (signal.aborted) throw cancelled();
	}

	/** A QuickPick that a Stop closes. */
	async function quickPick(items, options, signal) {
		alive(signal);
		const source = new vscode.CancellationTokenSource();
		const close = () => source.cancel();
		signal.addEventListener('abort', close, { once: true });
		try {
			const choice = await vscode.window.showQuickPick(items, options, source.token);
			alive(signal);
			return choice;
		} finally {
			signal.removeEventListener('abort', close);
			source.dispose();
		}
	}

	function requireTrust() {
		if (vscode.workspace.isTrusted) return true;
		void vscode.window.showErrorMessage('Trust this workspace to build and run its projects.');
		return false;
	}

	function report(error) {
		if (error.name === 'AbortError') return;
		const { action } = error;
		void vscode.window.showErrorMessage(error.message, ...action ? [action.title] : [])
			.then(choice => choice && vscode.commands.executeCommand(action.command, ...action.args));
	}

	const roots = () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
	const activeFile = () => {
		const uri = vscode.window.activeTextEditor?.document.uri;
		return uri?.scheme === 'file' ? uri.fsPath : undefined;
	};

	async function find({ folder, kind } = {}, signal) {
		const project = await projects.select(fs, {
			roots: roots(), file: activeFile(), folder, kind, remembered: state.get(PROJECT),
			ask: async all => {
				const items = all.map(item => ({ label: item.name, description: item.kind, detail: item.dir, item }));
				const choice = await quickPick(items, { title: 'Select Project', placeHolder: 'The project to build, run and debug' }, signal);
				if (choice) await state.update(PROJECT, choice.item.dir);
				return choice?.item;
			},
		});
		alive(signal);
		if (project === null) throw cancelled();
		if (!project) throw failure('No project with a build was found in this workspace.', ...EDIT_SCHEME);
		return project;
	}

	function kindContext(project, signal) {
		return {
			...project, fs, platform, signal,
			file: activeFile(),
			capture: async (command, args, cwd = project.dir) => {
				await which(command, cwd);
				return capture(command, args, cwd, signal);
			},
			/** One of several, asked once per workspace. */
			async pick(key, items, title) {
				if (items.length < 2) return items[0];
				const memory = `${key}:${project.dir}`;
				const known = items.find(item => item.label === state.get(memory));
				if (known) return known;
				const choice = await quickPick(items, { title }, signal);
				if (!choice) throw cancelled();
				await state.update(memory, choice.label);
				return choice;
			},
			short: path => relative(project.dir, path) || path,
		};
	}

	const task = async (project, step, options) => runTask(vscode, project, step, await which(step.command, step.cwd), { ...options, platform });

	/** One build at a time: a newer one terminates the older and waits for its end. */
	function build(project, steps, controller) {
		if (!steps.length) return Promise.resolve();
		if (current !== controller) current?.abort();
		current = controller;
		const result = tail.then(async () => {
			if (controller.signal.aborted) throw cancelled();
			await until(vscode.workspace.saveAll(false), controller.signal);
			for (const step of steps) {
				const code = await task(project, step, { action: 'build', signal: controller.signal });
				if (code !== 0) throw failure(`Building ${project.name} failed${code === undefined ? '' : ` with exit code ${code}`}. See the terminal for details.`, ...code === undefined ? [] : SEND_TO_AGENT);
			}
		});
		// Only a build in progress is replaced: its controller goes on to own the program.
		const settled = () => {
			if (current === controller) current = undefined;
		};
		tail = result.then(settled, settled);
		return result;
	}

	const kindOf = project => require(`./kinds/${project.kind}`);

	return {
		report,
		stop() {
			for (const controller of preparing) controller.abort();
		},

		async build(argument) {
			if (!requireTrust()) return false;
			const controller = new AbortController();
			try {
				await prepare(controller, async () => {
					const project = await find(argument, controller.signal);
					const steps = await kindOf(project).build(kindContext(project, controller.signal));
					alive(controller.signal);
					if (!steps.length) throw failure(`${project.name} has no build step.`, ...EDIT_SCHEME);
					await build(project, steps, controller);
				});
				return true;
			} catch (error) {
				if (!controller.signal.aborted) report(error);
				return false;
			}
		},

		/**
		 * The build of the project in `folder`, a copy of the workspace folder `of`, as one command line. Undefined without
		 * a build, and where there is something to choose: nobody is asked here.
		 */
		async command({ folder, of }) {
			if (!vscode.workspace.isTrusted || platform === 'win32') return undefined;
			const known = state.get(PROJECT);
			const remembered = known && projects.inside(of, known) ? join(folder, relative(of, known)) : undefined;
			const project = await projects.select(fs, { roots: [folder], remembered, ask: () => undefined });
			if (!project) return undefined;
			// A recipe may prepare the folder for its build. Here the build is not decided yet.
			const reading = { list: fs.list, read: fs.read, stat: fs.stat, write: async () => {} };
			const context = { ...kindContext(project, new AbortController().signal), fs: reading, file: undefined, pick: async (_key, items) => items.length < 2 ? items[0] : undefined };
			const steps = await kindOf(project).build(context);
			const lines = steps.map(step => {
				const line = [step.command, ...step.args].map(quoted).join(' ');
				return step.cwd === folder ? line : `(cd ${quoted(relative(folder, step.cwd))} && ${line})`;
			});
			return lines.length ? lines.join(' && ') : undefined;
		},

		/** Build, then the program in the terminal. Resolves with its exit code. */
		async run(config, controller, onStart) {
			const { signal } = controller;
			const release = hold(controller);
			let ended;
			try {
				const project = await find(config, signal);
				// The workbench can give a session up before its program is gone: nothing is built over a live one.
				const previous = programs.get(project.dir);
				const done = new Promise(resolve => (ended = resolve));
				const entry = { controller, done: Promise.all([previous?.done, done]) };
				programs.set(project.dir, entry);
				void entry.done.then(() => programs.get(project.dir) === entry && programs.delete(project.dir));
				if (previous) {
					previous.controller.abort();
					await until(previous.done, signal);
				}
				const plan = await kindOf(project).run(kindContext(project, signal));
				alive(signal);
				await build(project, plan.before, controller);
				const step = await plan.program();
				if (!step) throw cancelled();
				alive(signal);
				return await task(project, step, {
					action: 'run', signal,
					onStart: () => {
						release();
						onStart?.();
					},
				});
			} finally {
				ended?.();
				release();
			}
		},

		/** The provider: fixes the project of a Run, and turns a Debug into its debugger's configuration. */
		async resolve(_folder, config, token) {
			if (config.type && config.type !== TYPE) return config;
			if (!requireTrust() || token?.isCancellationRequested) return undefined;
			const controller = new AbortController();
			const { signal } = controller;
			const listener = token?.onCancellationRequested(() => controller.abort());
			try {
				return await prepare(controller, async () => {
					const project = await find(config, signal);
					const { folder, kind, ...rest } = config;
					const name = config.name || 'Run Project';
					if (config.noDebug) return { ...rest, type: TYPE, request: 'launch', name, folder: project.dir, kind: project.kind };
					const recipe = kindOf(project);
					// Before the build: nothing is worth waiting for without the debugger.
					const type = require('./debuggers').debugType(vscode, recipe.debugger);
					const plan = await recipe.debug({ ...kindContext(project, signal), type });
					alive(signal);
					await build(project, plan.before, controller);
					const debug = await plan.config();
					alive(signal);
					return debug && { ...rest, name, type, request: 'launch', ...debug };
				});
			} catch (error) {
				if (!signal.aborted) report(error);
				return undefined;
			} finally {
				listener?.dispose();
			}
		},
	};
}

module.exports = { createRunner, BUILDING };
