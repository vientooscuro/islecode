import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const os = require('node:os');
const exec = require('../lib/exec');
const derivedData = require('../lib/derived-data');
const commands = require('../commands');
const originals = { ...exec };
const { homedir } = os;
const { showWarningMessage } = vscode.window;

// Every path is below a new temporary folder that stands in for the home folder too.
let top: string, home: string, root: string, ws: string, app: string;
const file = (path: string, text = '') => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
const plist = (container: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>LastAccessedDate</key>\n\t<date>2026-12-01T10:00:00Z</date>\n\t<key>WorkspacePath</key>\n\t<string>${container}</string>\n</dict>\n</plist>\n`;
const made = (folder: string, container?: string) => {
	file(join(folder, 'Build/Products/a.o'));
	file(join(folder, 'Index.noindex/a'));
	if (container) file(join(folder, 'info.plist'), plist(container));
	return folder;
};
const locate = (options: object = {}) => derivedData.locate({ containers: [app], workspaceFolders: [ws], home, ...options });

beforeEach(() => {
	top = realpathSync(mkdtempSync(join(tmpdir(), 'rscode-derived-')));
	home = join(top, 'home');
	root = join(home, 'Library/Developer/Xcode/DerivedData');
	ws = join(home, 'code/App');
	app = join(ws, 'App.xcodeproj');
	file(join(app, 'project.pbxproj'));
	mkdirSync(root, { recursive: true });
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

test('every folder of the project is found and the shared caches and other projects stay', async () => {
	const own = [made(join(root, 'App-aaa'), app), made(join(root, 'App-bbb'), app)];
	made(join(root, 'App-ccc'), join(home, 'other/App.xcodeproj'));
	made(join(root, 'App-ddd'));
	file(join(root, 'App-eee/info.plist'), 'broken');
	file(join(root, 'CompilationCache.noindex/a'));
	file(join(root, 'ModuleCache.noindex/a'));
	expect(await locate()).toEqual({ folders: own, refused: [] });
	for (const folder of own) await derivedData.remove(folder);
	expect(own.map(folder => existsSync(folder))).toEqual([false, false]);
	for (const kept of ['App-ccc/info.plist', 'App-ddd/Build', 'App-eee/info.plist', 'CompilationCache.noindex/a', 'ModuleCache.noindex/a']) expect(existsSync(join(root, kept))).toBe(true);
	expect(await locate()).toEqual({ folders: [], refused: [] });
});

test('a binary info.plist is read by the caller', async () => {
	const folder = made(join(root, 'App-aaa'));
	file(join(folder, 'info.plist'), 'bplist00');
	expect((await locate({ readBinary: async () => app })).folders).toEqual([folder]);
	expect((await locate()).folders).toEqual([]);
});

test('the location of Xcode\'s own settings counts beside the standard one', async () => {
	const custom = join(top, 'disk/DD');
	const folders = [made(join(custom, 'App-aaa'), app), made(join(root, 'App-bbb'), app)];
	expect((await locate({ custom })).folders).toEqual(folders.sort());
	const relative = made(join(ws, 'DD/App-ccc'), app);
	expect((await locate({ custom: 'DD' })).folders).toContain(relative);
	expect(derivedData.derivedDataRoot(home, '~/DD', app)).toBe(join(home, 'DD'));
});

test('a configured folder goes with its info.plist or with Xcode\'s layout', async () => {
	const configured = made(join(ws, 'build'), app);
	made(join(root, 'App-aaa'), app);
	expect(await locate({ configured })).toEqual({ folders: [configured], refused: [] });
	rmSync(join(configured, 'info.plist'));
	expect(await locate({ configured: configured + '/' })).toEqual({ folders: [configured], refused: [] });
	expect(await locate({ configured: join(ws, 'missing') })).toEqual({ folders: [], refused: [] });
});

test('a configured folder that is not surely Xcode\'s output is refused', async () => {
	const refused = async (configured: string, reason: RegExp) => {
		const result = await locate({ configured });
		expect(result.folders).toEqual([]);
		expect(result.refused).toHaveLength(1);
		expect(result.refused[0].reason).toMatch(reason);
	};
	// Each has the layout or even the info.plist, so only the place decides.
	for (const folder of [ws, dirname(ws), home, dirname(home), root, dirname(root)]) {
		made(folder, app);
		await refused(folder, /holds the workspace, the project, the home folder or the DerivedData/);
	}
	const plain = join(ws, 'src');
	file(join(plain, 'Build/a'));
	await refused(plain, /does not look like a folder of Xcode/);
	await refused(made(join(ws, 'other'), join(home, 'other/App.xcodeproj')), /names another project/);
	file(join(ws, 'broken/info.plist'), 'broken');
	await refused(made(join(ws, 'broken')), /cannot be read/);
	const checkout = made(join(ws, 'checkout'), app);
	file(join(checkout, '.git/HEAD'));
	await refused(checkout, /holds a project or a repository/);
	await refused(file(join(ws, 'file')), /not a folder/);
	const outside = made(join(top, 'outside'), app);
	symlinkSync(outside, join(ws, 'link'));
	await refused(join(ws, 'link'), /symbolic link/);
	made(join(outside, 'nested'), app);
	await refused(join(ws, 'link/nested'), /symbolic link/);
	expect(existsSync(join(outside, 'Build/Products/a.o'))).toBe(true);
});

test('links are refused as a project folder and as the root, and are not followed inside', async () => {
	const outside = made(join(top, 'outside'), app);
	symlinkSync(outside, join(root, 'App-link'));
	expect(await locate()).toMatchObject({ folders: [], refused: [{ path: join(root, 'App-link'), reason: 'it is a symbolic link' }] });
	const folder = made(join(root, 'App-aaa'), app);
	symlinkSync(outside, join(folder, 'Build/link'));
	await derivedData.remove(folder);
	expect(existsSync(folder)).toBe(false);
	expect(existsSync(join(outside, 'info.plist'))).toBe(true);
	const custom = join(top, 'DD');
	symlinkSync(root, custom);
	expect((await locate({ custom })).refused).toContainEqual({ path: custom, reason: expect.stringContaining('symbolic link') });
});

// The command, over a home folder that is not the user's.
const env: any = {
	get root() { return ws; }, get container() { return { kind: 'project', path: app }; },
	context: { workspaceState: { get() {} } }, output: { appendLine() {} }, running: new Set(),
};
let locked = 0;
const capture = async (tool: string) => {
	if (tool.endsWith('sqlite3')) return locked-- > 0 ? { code: 1, stdout: '', stderr: 'Error: in prepare, database is locked (5)\n' } : { code: 0, stdout: '1\n', stderr: '' };
	if (tool.endsWith('defaults')) return { code: 1, stdout: '', stderr: 'does not exist' };
	throw new Error('unexpected tool ' + tool);
};
const command = async (answer?: string, paths: unknown = [app]) => {
	reset();
	const asked: any[] = [];
	// Other test files replace the property with one of their own.
	const folders = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders')!;
	Object.defineProperty(vscode.workspace, 'workspaceFolders', { configurable: true, value: [{ uri: { fsPath: ws } }] });
	(vscode.window as any).showWarningMessage = async (text: string, options: any) => { asked.push([text, options?.detail]); state.messages.push(text); return options?.modal ? answer : undefined; };
	os.homedir = () => home;
	exec.capture = capture;
	try {
		return { result: await commands.cleanBuildFolder(env, paths), asked, messages: [...state.messages] };
	} finally {
		Object.defineProperty(vscode.workspace, 'workspaceFolders', folders);
		(vscode.window as any).showWarningMessage = showWarningMessage;
		os.homedir = homedir;
		Object.assign(exec, originals);
	}
};

test('the command asks with the paths, and only Delete deletes', async () => {
	const folder = made(join(root, 'App-aaa'), app);
	const cancelled = await command();
	expect(cancelled.result).toBe(false);
	expect(cancelled.asked[0][0]).toBe('Delete the build folder of App.xcodeproj?');
	expect(cancelled.asked[0][1]).toContain(folder);
	expect(existsSync(folder)).toBe(true);
	expect((await command('Delete')).result).toBe(true);
	expect(existsSync(folder)).toBe(false);
	expect(await command('Delete')).toMatchObject({ result: true, asked: [], messages: ['App.xcodeproj has no build folder to clean.'] });
	expect(env.running.size).toBe(0);
});

test('the command waits for a build that holds the database', async () => {
	const folder = made(join(root, 'App-aaa'), app);
	file(join(folder, 'Build/Intermediates.noindex/XCBuildData/build.db'));
	locked = 1;
	const started = Date.now();
	expect((await command('Delete')).result).toBe(true);
	expect(Date.now() - started).toBeGreaterThan(1500);
	expect(existsSync(folder)).toBe(false);
});

test('a project outside the workspace is refused and a workspace above the project goes with it', async () => {
	const folder = made(join(root, 'Other-aaa'), join(home, 'other/Other.xcodeproj'));
	file(join(home, 'other/Other.xcodeproj/project.pbxproj'));
	expect((await command('Delete', [join(home, 'other/Other.xcodeproj')])).messages).toEqual(['Xcode: Choose a local Xcode workspace or project.']);
	expect(existsSync(folder)).toBe(true);
	const module = join(ws, 'Projects/Kit/Kit.xcodeproj');
	file(join(module, 'project.pbxproj'));
	const above = made(join(root, 'App-aaa'), app);
	const { asked, result } = await command('Delete', [module]);
	expect([result, asked[0][1].includes(above), existsSync(above)]).toEqual([true, true, false]);
});

test('an untrusted workspace deletes nothing', async () => {
	const folder = made(join(root, 'App-aaa'), app);
	const trust = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted')!;
	Object.defineProperty(vscode.workspace, 'isTrusted', { configurable: true, get: () => false });
	try {
		expect((await command('Delete')).result).toBe(false);
	} finally {
		Object.defineProperty(vscode.workspace, 'isTrusted', trust);
	}
	expect(existsSync(folder)).toBe(true);
});
