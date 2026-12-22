'use strict';
// Analyze Binary Size: builds the scheme with a link map and shows which target, library, file and symbol the bytes of
// each binary come from. The two settings only link again, no source is compiled for them.
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const ui = require('./ui');
const { readLinkMap } = require('./lib/link-map');
const { makeNonce, page } = require('./lib/webview-page');

// Without ENABLE_DEBUG_DYLIB=NO the app of a Debug build is a stub, and its map takes the place of the code's.
const FLAGS = ['LD_GENERATE_MAP_FILE=YES', 'ENABLE_DEBUG_DYLIB=NO'];
const at = (list, index) => Number.isInteger(index) ? list?.[index] : undefined;
const folders = () => (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.fsPath);

/** The configuration to measure: the scheme archives with one of its own, which is what users download. */
async function chooseConfiguration(env, { scheme, configuration }) {
	const { selectedScheme } = require('./lib/run-scheme');
	const { launchConfiguration } = require('./lib/scheme-picker');
	const text = await selectedScheme(env.container, scheme, folders()).catch(() => undefined);
	const archive = launchConfiguration(text, 'ArchiveAction');
	if (!archive || archive === configuration) return configuration;
	const picked = await vscode.window.showQuickPick([
		{ label: archive, description: 'Used by Archive, the size users get' },
		{ label: configuration, description: 'Used by Build and Run' },
	], { title: 'Analyze Binary Size', placeHolder: 'Choose the configuration to measure' });
	return picked?.label;
}

/**
 * The link maps of a build, from the settings it was made with. The folder also keeps those of other schemes, so a target
 * the settings do not name, as an implicit dependency, counts only when its binary is inside a product they do name.
 */
async function linkMaps(settings) {
	const found = [];
	const targets = new Set(settings.map(s => s.TARGET_TEMP_DIR));
	const shipped = new Set();
	for (const s of settings) {
		if (!s.TARGET_BUILD_DIR || !s.WRAPPER_NAME) continue;
		for (const name of await fs.readdir(path.join(s.TARGET_BUILD_DIR, s.WRAPPER_NAME), { recursive: true }).catch(() => [])) shipped.add(path.basename(name));
	}
	const places = new Set(settings.map(s => s.OBJROOT && JSON.stringify([s.OBJROOT, `${s.CONFIGURATION}${s.EFFECTIVE_PLATFORM_NAME ?? ''}`])).filter(Boolean));
	const list = async (dir, ending) => (await fs.readdir(dir).catch(() => [])).filter(name => name.endsWith(ending)).map(name => path.join(dir, name));
	for (const place of places) {
		const [root, products] = JSON.parse(place);
		// <OBJROOT>/<project>.build/<configuration><platform>/<target>.build/<product>-LinkMap-<variant>-<arch>.txt
		for (const project of await list(root, '.build')) {
			for (const target of await list(path.join(project, products), '.build')) {
				for (const file of await list(target, '.txt')) {
					const product = /^(.+)-LinkMap-[^-]+-[^-]+\.txt$/.exec(path.basename(file))?.[1];
					if (product && (targets.has(target) || shipped.has(product))) found.push(file);
				}
			}
		}
	}
	return found;
}

/** Swift and C++ names as the source spells them; a name that is neither stays. */
async function demangle(runner, names) {
	const result = [...names];
	for (const [tool, args, pattern] of [['swift-demangle', ['-compact', '-simplified'], /^_\$[sS]/], ['c++filt', [], /^__Z/]]) {
		const wanted = names.flatMap((name, index) => pattern.test(name) && !/\s/.test(name) ? [index] : []);
		if (!wanted.length) continue;
		const { code, stdout } = await runner.capture('xcrun', [tool, ...args, ...wanted.map(index => names[index])], {}).catch(() => ({}));
		const lines = stdout?.trimEnd().split('\n');
		if (code === 0 && lines.length === wanted.length) wanted.forEach((index, at) => { result[index] = lines[at]; });
	}
	return result;
}

function createPanel(env) {
	let panel, report, selected = 0, ready = false;

	const send = message => Promise.resolve(panel?.webview.postMessage(message)).catch(() => {});
	function update() {
		if (!ready || !panel?.visible || !report) return;
		const { groups, sections } = report.binaries[selected];
		void send({
			type: 'state', id: report.id, scheme: report.scheme, configuration: report.configuration, optimized: report.optimized, selected,
			binaries: report.binaries.map(({ name, arch, total }) => ({ name, arch, total })), sections,
			groups: groups.map(({ name, kind, size, files }) => ({ name, kind, size, files: files.map(file => ({ name: file.name, size: file.size })) })),
		});
	}

	async function handle(owner, message) {
		if (panel !== owner || !message || typeof message !== 'object') return;
		if (message.type === 'ready') {
			ready = true;
			return update();
		}
		if (!report || message.id !== report.id) return;
		if (message.type === 'select' && at(report.binaries, message.binary)) {
			selected = message.binary;
			return update();
		}
		const current = report;
		const file = at(at(at(current.binaries, message.binary)?.groups, message.group)?.files, message.file);
		if (!file) return;
		if (message.type === 'symbols') {
			const names = await demangle(ui.runner(env), file.symbols.map(item => item.name));
			if (panel !== owner || report !== current) return;
			const { binary, group } = message;
			return send({ type: 'symbols', id: current.id, binary, group, file: message.file, more: file.more, symbols: file.symbols.map(({ size }, index) => ({ name: names[index], size })) });
		}
		if (message.type === 'open') {
			const source = await require('./lib/link-source').sourceOf(file.name, folders()).catch(() => undefined);
			try {
				if (source) return await vscode.window.showTextDocument(vscode.Uri.file(source));
			} catch {
				// Deleted since the search, or not a text file: the message below says enough.
			}
			return vscode.window.showInformationMessage(`The workspace has no single source file for ${file.name}.`);
		}
	}

	function show(next) {
		report = next;
		selected = 0;
		if (panel) {
			panel.reveal();
			return update();
		}
		const root = vscode.Uri.joinPath(env.context.extensionUri, 'webview');
		const owner = panel = vscode.window.createWebviewPanel('rscode.xcode.binarySize', 'Binary Size', vscode.ViewColumn.Active,
			{ enableScripts: true, enableForms: false, localResourceRoots: [root], retainContextWhenHidden: false });
		const { webview } = owner;
		const uri = file => webview.asWebviewUri(vscode.Uri.joinPath(root, file)).toString();
		const subscriptions = [
			webview.onDidReceiveMessage(message => handle(owner, message)),
			// A hidden page is released. The new one says when it is ready.
			owner.onDidChangeViewState(() => { if (!owner.visible) ready = false; }),
		];
		owner.onDidDispose(() => {
			subscriptions.forEach(item => item.dispose());
			if (panel === owner) {
				panel = report = undefined;
				ready = false;
			}
		});
		webview.html = page({ nonce: makeNonce(), cspSource: webview.cspSource, scriptUri: uri('size.js'), styleUri: uri('size.css'), title: 'Binary Size' });
	}

	return { show, dispose() { panel?.dispose(); } };
}

async function analyze(env, panel) {
	await require('./build').perform(env, 'build', {
		title: 'Analyze Binary Size', flags: FLAGS, configure: selection => chooseConfiguration(env, selection),
		async done({ scheme, configuration, args, signal, environment }) {
			const settings = await ui.runner(env, signal).capture('xcodebuild', [...args, '-showBuildSettings', '-json'], { cwd: env.root, env: environment });
			if (settings.aborted || signal.aborted) return;
			if (settings.code !== 0) throw new Error('xcodebuild could not say where it put the link maps.');
			const targets = JSON.parse(settings.stdout).map(entry => entry.buildSettings ?? {});
			const binaries = [];
			for (const file of await linkMaps(targets)) {
				const map = await readLinkMap(file, signal);
				// A package's objects are merged into one file, which is linked into the app and counted there.
				if (map.path.endsWith('.o') || !await fs.stat(map.path).catch(() => undefined)) continue;
				binaries.push({ ...map, name: path.basename(map.path) });
			}
			if (!binaries.length) throw new Error('This build linked no app, framework or extension, so there is no size to show.');
			// The symbols of an unoptimized build are larger than what is shipped, and the page says so.
			const optimized = !targets.some(s => s.SWIFT_OPTIMIZATION_LEVEL === '-Onone' || s.GCC_OPTIMIZATION_LEVEL === '0');
			binaries.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
			panel.show({ id: makeNonce(), scheme, configuration, optimized, binaries });
		},
	});
}

function register(env) {
	const panel = createPanel(env);
	return [
		vscode.commands.registerCommand('rscode.xcode.analyzeSize', async () => {
			try {
				await analyze(env, panel);
			} catch (error) {
				if (error.name !== 'AbortError') vscode.window.showErrorMessage('Xcode: ' + error.message);
			}
		}),
		panel,
	];
}

module.exports = { register, linkMaps, demangle };
