'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function openArgs(name, target, app = process.env.RSCODE_XCODE_APP) {
	const files = target ? [target] : [];
	if (name === 'Instruments') {
		if (app) return ['-a', path.join(app, 'Contents/Applications/Instruments.app'), ...files];
		return target ? files : ['-b', 'com.apple.dt.Instruments'];
	}
	if (name === 'Simulator') {
		// Some Xcode versions no longer bundle Simulator.
		const simulator = app && path.join(app, 'Contents/Developer/Applications/Simulator.app');
		return ['-a', simulator && fs.existsSync(simulator) ? simulator : 'Simulator'];
	}
	return ['-a', app || 'Xcode', ...files];
}

async function installation(app) {
	if (!path.isAbsolute(app) || !app.endsWith('.app')) return;
	try {
		const tool = path.join(app, 'Contents/Developer/usr/bin/xcodebuild');
		if (!(await fs.promises.stat(tool)).isFile()) return;
		await fs.promises.access(tool, fs.constants.X_OK);
		const info = path.join(app, 'Contents/Info.plist');
		// Xcode's full Info.plist can exceed capture's per-line limit.
		const field = async key => {
			const result = await require('./exec').capture('/usr/bin/plutil', ['-extract', key, 'raw', info]);
			return result.code === 0 ? result.stdout.trim() : undefined;
		};
		if (await field('CFBundleIdentifier') !== 'com.apple.dt.Xcode') return;
		const version = await field('CFBundleShortVersionString');
		if (version) return { label: `Xcode ${version}`, detail: app, app };
	} catch {
		// Ignore unrelated applications and incomplete or inaccessible bundles.
	}
}

async function installations(saved, active) {
	const apps = new Set([saved, active].filter(Boolean));
	for (const dir of ['/Applications', path.join(os.homedir(), 'Applications')]) {
		const names = await fs.promises.readdir(dir).catch(() => []);
		for (const name of names) if (name.endsWith('.app')) apps.add(path.join(dir, name));
	}
	const items = await Promise.all([...apps].map(installation));
	return items.filter(Boolean).sort((a, b) => b.label.localeCompare(a.label, 'en', { numeric: true }));
}

/** The Xcode saved for the project of this window and the one for all others, '' where nothing is. */
function savedVersions(vscode) {
	const config = vscode.workspace.getConfiguration('rscode.xcode');
	const text = value => typeof value === 'string' ? value : '';
	const project = vscode.workspace.workspaceFolders?.[0]?.uri;
	const root = project?.scheme === 'file' ? project.fsPath : undefined;
	const projects = config.inspect('projectApplicationPaths')?.globalValue ?? {};
	return { config, root, projects, own: root ? text(projects[root]) : '', common: text(config.inspect('applicationPath')?.globalValue) };
}

/** Saves the choice for the open project, or for all projects in a window without one. */
async function selectVersion(vscode, discover = installations, active = process.env.RSCODE_XCODE_APP || '') {
	const { config, root, projects, own, common } = savedVersions(vscode);
	const saved = root ? own : common;
	const items = await discover(saved, active);
	const unavailable = active && !items.some(item => item.app === active);
	const inherited = 'Inherit DEVELOPER_DIR or use xcode-select';
	items.push(root
		? { label: 'Use Default for All Projects', detail: common || inherited, app: '' }
		: { label: 'Use System Default', detail: unavailable ? `Reset unavailable Xcode at ${active}` : inherited, app: '' });
	const current = root && !own ? '' : active;
	for (const item of items) {
		if (item.app === current) item.description = 'Current';
	}
	items.push({ label: 'Browse for Xcode...' });
	const picked = await vscode.window.showQuickPick(items, {
		title: root ? `Select Xcode Version for ${path.basename(root)}` : 'Select Xcode Version',
		placeHolder: `Switching Xcode restarts extensions in this window.${root ? '' : ' Reload other windows to apply.'}`,
		matchOnDetail: true,
	});
	if (!picked) return;
	let app = picked.app;
	if (app === undefined) {
		const files = await vscode.window.showOpenDialog({ title: 'Select Xcode', filters: { Applications: ['app'] }, canSelectMany: false });
		if (!files?.length) return;
		app = files[0].fsPath;
		if (!(await installation(app))) {
			await vscode.window.showErrorMessage('Select an Xcode application containing xcodebuild.');
			return;
		}
	}
	if (saved !== app && root) {
		const { [root]: _, ...others } = projects;
		const next = app ? { ...others, [root]: app } : others;
		await config.update('projectApplicationPaths', Object.keys(next).length ? next : undefined, vscode.ConfigurationTarget.Global);
	} else if (saved !== app) {
		await config.update('applicationPath', app || undefined, vscode.ConfigurationTarget.Global);
	}
	if (active !== (app || (root ? common : ''))) await vscode.commands.executeCommand('workbench.action.restartExtensionHost');
}

module.exports = { openArgs, selectVersion, installation };
