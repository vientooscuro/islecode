'use strict';
// The fixes the view offers. Everything that changes the machine or the project asks first; long work runs as a task in
// a terminal the user can watch and stop, and the view refreshes when it ends. Nothing here uses sudo.
const fs = require('node:fs');
const path = require('node:path');
const exec = require('./exec');
const derived = require('./derived-data');
const parse = require('./parse');

const TASK_TYPE = 'rscode-environment';
const SOFTWARE_UPDATE = 'x-apple.systempreferences:com.apple.Software-Update-Settings.extension';
const TRASH = '/usr/bin/trash';

function createActions(vscode, controller) {
	const facts = () => controller.facts ?? {};
	const settings = () => vscode.workspace.getConfiguration('rscode.environment');

	const confirm = async (message, detail, button) => (await vscode.window.showWarningMessage(message, { modal: true, detail }, button)) === button;

	/** Runs `file args` as a task in `cwd`; the view refreshes when its process ends. */
	async function task(name, file, args, cwd) {
		const execution = new vscode.ShellExecution(file, args, { cwd });
		const item = new vscode.Task({ type: TASK_TYPE, action: name }, vscode.TaskScope.Workspace, name, 'Environment', execution);
		item.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, clear: true };
		const started = await vscode.tasks.executeTask(item);
		controller.afterTask(started);
		return started;
	}

	let trashTool;
	const canTrash = async () => settings().get('derivedData.useTrash', true) && await (trashTool ??= fs.promises.access(TRASH, fs.constants.X_OK).then(() => true, () => false));

	/** Moves `paths` to the Trash when the setting allows and macOS has the trash tool, else removes them. */
	async function remove(paths) {
		const useTrash = await canTrash();
		const result = useTrash
			? await exec.capture(TRASH, paths, { timeoutMs: 10 * 60 * 1000 })
			: await exec.capture('/bin/rm', ['-rf', '--', ...paths], { timeoutMs: 10 * 60 * 1000 });
		if (result.code !== 0) {
			await vscode.window.showErrorMessage(`Could not ${useTrash ? 'move DerivedData to the Trash' : 'delete DerivedData'}: ${exec.firstError(result) ?? `exit ${result.code}`}`);
			return false;
		}
		return useTrash;
	}

	async function sizes(paths) {
		return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Measuring DerivedData...', cancellable: true }, async (_, token) => {
			const abort = new AbortController();
			const subscription = token.onCancellationRequested(() => abort.abort());
			try {
				const result = await exec.capture('/usr/bin/du', ['-sk', ...paths], { timeoutMs: 5 * 60 * 1000, signal: abort.signal });
				return result.aborted ? undefined : parse.diskUsage(result.stdout);
			} finally {
				subscription.dispose();
			}
		});
	}

	const trashNote = async () => await canTrash() ? ' The folders go to the Trash: empty it to free the space.' : ' The folders are deleted.';

	return {
		refresh: () => controller.refresh({ force: true }),

		async selectXcode() {
			const commands = await vscode.commands.getCommands(true);
			if (commands.includes('rscode.xcode.selectVersion')) return vscode.commands.executeCommand('rscode.xcode.selectVersion');
			return vscode.window.showWarningMessage('Selecting Xcode needs the Xcode extension.');
		},

		restartExtensions: () => vscode.commands.executeCommand('workbench.action.restartExtensionHost'),

		openSoftwareUpdate: () => exec.capture('/usr/bin/open', [SOFTWARE_UPDATE], { timeoutMs: 10000 }),

		async showCommand(command) {
			const copy = 'Copy Command';
			if ((await vscode.window.showInformationMessage(`Run this in a terminal: ${command}`, copy)) === copy) await vscode.env.clipboard.writeText(command);
		},

		async downloadPlatform() {
			const version = facts().xcode?.version;
			if (!(await confirm(`Download the iOS platform${version ? ` for Xcode ${version}` : ''}?`, 'xcodebuild downloads the iOS simulator runtime, several gigabytes, in a terminal.', 'Download'))) return;
			return task('Download iOS Platform', '/usr/bin/xcodebuild', ['-downloadPlatform', 'iOS'], controller.root());
		},

		async cleanProjectDerivedData() {
			const data = facts().derivedData;
			const project = data?.project;
			if (!project?.exists) return vscode.window.showInformationMessage('This project has no DerivedData folder.');
			if (!derived.safeToClean(project.path, { root: controller.root() })) return vscode.window.showErrorMessage(`Refusing to clean ${project.path}: it contains the workspace or the home folder.`);
			const size = project.size === undefined || project.size === null ? '' : ` (${derived.formatSize(project.size)})`;
			if (!(await confirm(`Clean this project's DerivedData${size}?`, `${project.path}\n\nThe next build starts from scratch and packages are fetched again. Stop running builds first.${await trashNote()}`, 'Clean'))) return;
			await remove([project.path]);
			controller.probes.invalidate('du:');
			return controller.refresh({ force: true });
		},

		async cleanOldDerivedData() {
			const data = facts().derivedData;
			if (!data?.entries) return vscode.window.showInformationMessage('DerivedData is still being read. Try again in a moment.');
			const days = settings().get('derivedData.olderThanDays', 14);
			const keep = data.project?.exists ? [path.basename(data.project.path)] : [];
			const old = derived.olderThan(data.entries, days, Date.now(), keep).map(entry => path.join(data.location, entry.name)).filter(folder => derived.safeToClean(folder, { root: controller.root() }));
			if (!old.length) return vscode.window.showInformationMessage(`No project in DerivedData was unused for ${days} days.`);
			const measured = await sizes(old);
			if (!measured) return;
			const total = [...measured.values()].reduce((sum, kib) => sum + kib, 0);
			const names = old.map(folder => path.basename(folder));
			const list = names.slice(0, 15).join('\n') + (names.length > 15 ? `\n...and ${names.length - 15} more` : '');
			if (!(await confirm(`Clean ${old.length} DerivedData folder${old.length === 1 ? '' : 's'} unused for ${days} days (${derived.formatSize(total)})?`, `${list}\n\nThis project's folder is kept.${await trashNote()}`, 'Clean'))) return;
			await remove(old);
			controller.probes.invalidate('du:');
			controller.probes.invalidate('ddEntries');
			return controller.refresh({ force: true });
		},

		async revealDerivedData() {
			const data = facts().derivedData;
			const target = data?.project?.exists ? data.project.path : data?.location ?? derived.DEFAULT_LOCATION;
			const exists = await fs.promises.access(target).then(() => true, () => false);
			return exec.capture('/usr/bin/open', exists ? ['-R', target] : [path.dirname(target)], { timeoutMs: 10000 });
		},

		podInstall() {
			const pods = facts().pods;
			if (!pods) return;
			return pods.bundler ? task('pod install', 'bundle', ['exec', 'pod', 'install'], pods.dir) : task('pod install', 'pod', ['install'], pods.dir);
		},

		bundleInstall() {
			const pods = facts().pods;
			if (pods) return task('bundle install', 'bundle', ['install'], pods.dir);
		},

		async resolvePackages() {
			const packages = facts().packages;
			if (!packages) return;
			if (packages.kind === 'swiftpm') return task('Resolve Packages', 'swift', ['package', 'resolve'], controller.root());
			const kind = packages.container.endsWith('.xcworkspace') ? '-workspace' : '-project';
			const args = ['-resolvePackageDependencies', kind, packages.container];
			const selection = await controller.xcodeSelection();
			if (selection?.scheme) args.push('-scheme', selection.scheme);
			const configured = vscode.workspace.getConfiguration('sweetpad.build').get('derivedDataPath');
			if (typeof configured === 'string' && configured) args.push('-derivedDataPath', path.resolve(controller.root(), configured));
			return task('Resolve Packages', '/usr/bin/xcodebuild', args, path.dirname(packages.container));
		},

		lfsPull() {
			const git = facts().git;
			if (git?.dirs) return task('git lfs pull', 'git', ['lfs', 'pull'], git.dirs.topLevel);
		},

		async setUpWorktree() {
			const info = facts().worktree;
			const steps = info?.steps;
			if (!info?.linked || !steps) return vscode.window.showInformationMessage('This folder is not a linked git worktree.');
			if (!steps.copies.length && !steps.commands.length) return vscode.window.showInformationMessage('Nothing to set up: rscode.environment.worktreeSetup lists no missing file and no command.');
			const lines = [
				...steps.copies.map(copy => `Copy ${path.relative(info.main, copy.from)} -> ${path.relative(info.here, copy.to)}`),
				...steps.commands.map(command => `Run: ${command}`),
			];
			if (!(await confirm('Set up this worktree?', `From ${info.main}\n\n${lines.join('\n')}`, 'Set Up'))) return;
			for (const copy of steps.copies) {
				// ditto copies bundles with their internal links and creates the parent folders; a symlink to the main
				// checkout would break builds that resolve framework paths.
				const result = await exec.capture('/usr/bin/ditto', [copy.from, copy.to], { timeoutMs: 10 * 60 * 1000 });
				if (result.code !== 0) {
					await vscode.window.showErrorMessage(`Could not copy ${copy.from}: ${exec.firstError(result) ?? `exit ${result.code}`}`);
					return controller.refresh({ force: true });
				}
			}
			if (steps.commands.length) {
				const execution = new vscode.ShellExecution(steps.commands.join(' && '), { cwd: info.here });
				const item = new vscode.Task({ type: TASK_TYPE, action: 'Set Up Worktree' }, vscode.TaskScope.Workspace, 'Set Up Worktree', 'Environment', execution);
				controller.afterTask(await vscode.tasks.executeTask(item));
			}
			return controller.refresh({ force: true });
		},

		openSettings: (query = 'rscode.environment') => vscode.commands.executeCommand('workbench.action.openSettings', query),

		show: async () => {
			try {
				await vscode.commands.executeCommand('rscode.environment.view.focus');
			} catch {
				await vscode.commands.executeCommand('workbench.view.explorer');
			}
		},
	};
}

module.exports = { createActions, TASK_TYPE, SOFTWARE_UPDATE };
