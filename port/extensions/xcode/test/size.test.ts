import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const exec = require('../lib/exec');
const { register, demangle } = require('../size');
const originals = { ...exec };
let root: string, maps: string, env: any, disposables: any[], builds: string[][], captures: string[][], buildCode: number, writesMap: boolean;
const restored: (() => void)[] = [];
function replace(object: any, key: string, value: any) {
	const before = object[key];
	object[key] = value;
	restored.push(() => before === undefined ? delete object[key] : object[key] = before);
}
function writeMap(dir: string, product: string, binary: string) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${product}-LinkMap-normal-arm64.txt`), readFileSync(join(import.meta.dir, 'fixtures/link-map.txt'), 'utf8').replace(/^# Path: .*/, `# Path: ${join(root, binary)}`));
}
const analyze = () => state.registered.get('rscode.xcode.analyzeSize')!();
let panel: any, posted: any[], receive: (message: any) => any;

beforeEach(() => {
	reset();
	root = realpathSync(mkdtempSync(join(tmpdir(), 'xcode-size-')));
	const schemes = join(root, 'App.xcodeproj/xcshareddata/xcschemes');
	mkdirSync(schemes, { recursive: true });
	writeFileSync(join(schemes, 'App.xcscheme'), '<Scheme><LaunchAction buildConfiguration = "Debug"/><ArchiveAction buildConfiguration = "Release"/></Scheme>');
	maps = join(root, 'obj/App.build/Release-iphonesimulator/App.build');
	mkdirSync(maps, { recursive: true });
	mkdirSync(join(root, 'products/App.app/Frameworks/Kit.framework'), { recursive: true });
	writeFileSync(join(root, 'products/App.app/App'), '');
	writeFileSync(join(root, 'products/App.app/Frameworks/Kit.framework/Kit'), '');
	builds = [];
	captures = [];
	buildCode = 0;
	writesMap = true;
	state.folders = [root];
	state.config['sweetpad.build.scheme'] = 'App';
	state.config['sweetpad.build.configuration'] = 'Debug';
	state.config['sweetpad.build.destination'] = { type: 'iOSSimulator', id: 'iossimulator-123', name: 'iPhone Air' };
	exec.run = async (_: string, args: string[]) => {
		builds.push(args);
		if (writesMap) writeMap(maps, 'App', 'products/App.app/App');
		return { code: buildCode, aborted: false };
	};
	exec.capture = async (_: string, args: string[]) => {
		captures.push(args);
		if (args.includes('-list')) return { code: 0, stdout: JSON.stringify({ project: { name: 'App', schemes: ['App'], configurations: ['Debug', 'Release'], targets: ['App'] } }) };
		if (args.includes('-showBuildSettings')) return { code: 0, stdout: JSON.stringify([{ buildSettings: { OBJROOT: join(root, 'obj'), TARGET_TEMP_DIR: maps, TARGET_BUILD_DIR: join(root, 'products'), WRAPPER_NAME: 'App.app', CONFIGURATION: 'Release', EFFECTIVE_PLATFORM_NAME: '-iphonesimulator', SWIFT_OPTIMIZATION_LEVEL: '-O' } }]) };
		if (args[0] === 'swift-demangle') return { code: 0, stdout: args.slice(3).map(() => 'ContentView.body.getter\n').join('') };
		throw new Error('unexpected ' + args[0]);
	};
	posted = [];
	replace(vscode.window, 'showQuickPick', async (items: any[]) => state.pick ? state.pick(items) : items[0]);
	replace(vscode.window, 'createWebviewPanel', () => {
		let dispose: any;
		return panel = {
			visible: true, reveal: mock(() => {}), dispose: () => dispose?.(), onDidDispose: (fn: any) => { dispose = fn; }, onDidChangeViewState: () => ({ dispose() {} }),
			webview: { cspSource: 'vscode-resource:', asWebviewUri: (uri: any) => uri.fsPath, postMessage: async (message: any) => { posted.push(message); }, onDidReceiveMessage: (fn: any) => { receive = fn; return { dispose() {} }; } },
		};
	});
	env = {
		root, container: { kind: 'project', path: join(root, 'App.xcodeproj'), name: 'App' }, context: { extensionUri: vscode.Uri.file('/ext'), workspaceState: { get() {}, async update() {} } },
		output: { show() {}, appendLine() {} }, running: new Set(),
	};
	panel = undefined;
	disposables = register(env);
});
afterEach(() => {
	disposables.forEach(item => item.dispose());
	Object.assign(exec, originals);
	restored.splice(0).reverse().forEach(fn => fn());
	rmSync(root, { recursive: true, force: true });
});

test('measures the configuration Archive uses, with a link map and without the debug dylib', async () => {
	let offered: string[] = [];
	state.pick = (items: any[]) => (offered = items.map(item => item.label), items[0]);
	await analyze();
	expect(state.messages).toEqual([]);
	expect(offered).toEqual(['Release', 'Debug']);
	expect(builds).toHaveLength(1);
	expect(builds[0]).toEqual(expect.arrayContaining(['-configuration', 'Release', 'LD_GENERATE_MAP_FILE=YES', 'ENABLE_DEBUG_DYLIB=NO']));
	expect(builds[0].at(-1)).toBe('build');
	const settings = captures.find(args => args.includes('-showBuildSettings'))!;
	expect(settings).toContain('ENABLE_DEBUG_DYLIB=NO');
	expect(settings).not.toContain('-allowProvisioningUpdates');
	expect(posted).toEqual([]);
	await receive({ type: 'ready' });
	expect(posted[0]).toMatchObject({ type: 'state', scheme: 'App', configuration: 'Release', optimized: true, binaries: [{ name: 'App', arch: 'arm64', total: 0x4c0 }] });
	expect(posted[0].groups[0]).toEqual({ name: 'App', kind: 'target', size: 0x1a0, files: [{ name: 'Tally.o', size: 0x120 }, { name: 'ContentView.o', size: 0x80 }] });
	expect(JSON.stringify(posted[0])).not.toContain(root);
});

test('only binaries of this build are listed: not another scheme, a deleted target or a merged package', async () => {
	const beside = (target: string) => join(maps, `../${target}.build`);
	writeMap(beside('Kit'), 'Kit', 'products/App.app/Frameworks/Kit.framework/Kit');
	writeMap(beside('OldTool'), 'OldTool', 'products/App.app/App');
	writeMap(maps, 'Gone', 'products/Gone');
	writeFileSync(join(root, 'products/Networking.o'), '');
	writeMap(maps, 'Networking', 'products/Networking.o');
	await analyze();
	await receive({ type: 'ready' });
	expect(posted[0].binaries.map((item: any) => item.name)).toEqual(['App', 'Kit']);
});

test('the page gets readable symbols, opens a source and is refused anything else', async () => {
	await analyze();
	await receive({ type: 'ready' });
	const { id } = posted[0];
	await receive({ type: 'symbols', id, binary: 0, group: 0, file: 1 });
	expect(posted[1]).toMatchObject({ type: 'symbols', group: 0, file: 1, more: 0, symbols: [{ name: 'ContentView.body.getter', size: 0x80 }] });
	const source = join(root, 'ContentView.swift');
	writeFileSync(source, '');
	replace(vscode.workspace, 'findFiles', async (glob: string) => glob.includes('ContentView') ? [{ fsPath: source }] : []);
	await receive({ type: 'open', id, binary: 0, group: 0, file: 1 });
	expect(state.opened).toEqual([source]);
	await receive({ type: 'open', id, binary: 0, group: 0, file: 0 });
	expect(state.messages.at(-1)).toContain('no single source file for Tally.o');
	replace(vscode.window, 'showTextDocument', async () => { throw new Error('gone'); });
	await receive({ type: 'open', id, binary: 0, group: 0, file: 1 });
	expect(state.messages.at(-1)).toContain('no single source file for ContentView.o');
	const count = posted.length;
	for (const message of [null, { type: 'symbols', id: 'old', binary: 0, group: 0, file: 0 }, { type: 'symbols', id, binary: 0, group: '__proto__', file: 0 }, { type: 'select', id, binary: 9 }, { type: 'open', id, binary: 0, group: 0, file: 99 }]) await receive(message);
	expect(posted).toHaveLength(count);
});

test('giving up the choice builds nothing, and a failed build or one without a link says so', async () => {
	state.pick = () => undefined;
	await analyze();
	expect(builds).toEqual([]);
	state.pick = undefined;
	writesMap = false;
	await analyze();
	expect(state.messages.at(-1)).toContain('linked no app, framework or extension');
	buildCode = 65;
	await analyze();
	expect(state.messages.at(-1)).toContain('Analyze Binary Size failed');
	expect(panel).toBeUndefined();
	expect(env.running.size).toBe(0);
});

test('demangle keeps the names when a tool is missing or answers with another count', async () => {
	const names = ['_main', '_$s3App1aSivp', '__Z3foov'];
	expect(await demangle({ capture: async () => { throw new Error('no xcrun'); } }, names)).toEqual(names);
	expect(await demangle({ capture: async () => ({ code: 0, stdout: 'a\nb\n' }) }, names)).toEqual(names);
	expect(await demangle({ capture: async (_: string, [tool]: string[]) => ({ code: 0, stdout: tool === 'c++filt' ? 'foo()\n' : 'a\n' }) }, names)).toEqual(['_main', 'a', 'foo()']);
});

test('the page script never parses names as HTML', () => {
	expect(readFileSync(`${import.meta.dir}/../webview/size.js`, 'utf8')).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
});
