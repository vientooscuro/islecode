import { expect, test } from 'bun:test';
import setup from './sweetpad-setup.js';

const APP = '/w/App.xcworkspace';

/** A window with the folder `/w` and SweetPad's `ensure`, which logs its argument. */
function start({ markers = [] as string[], container = APP as string | undefined, trusted = true, docs = [] as any[] } = {}) {
	const calls: any[] = [], opened: any[] = [], granted: any[] = [];
	const state = { container, all: new Set(markers) };
	const workspace = {
		isTrusted: trusted, textDocuments: docs,
		getWorkspaceFolder: ({ fsPath }: any) => fsPath.startsWith('/w/') ? { uri: { fsPath: '/w' } } : undefined,
		onDidOpenTextDocument: (l: any) => opened.push(l), onDidGrantWorkspaceTrust: (l: any) => granted.push(l),
	};
	const vscode = { workspace, Uri: { file: (fsPath: string) => ({ fsPath }) }, extensions: { getExtension: () => ({ activate: async () => ({ containerPath: () => state.container }) }) } };
	const files = { exists: (path: string) => state.all.has(path), list: () => [] };
	const memento = { get: (key: string) => key === 'build.xcodeScheme' ? 'App' : undefined };
	setup(async (options: any) => { calls.push(options); state.all.add('/w/buildServer.json'); }, { workspaceState: memento }, vscode, files);
	return {
		calls, state,
		async open(path: string, languageId = 'swift', scheme = 'file') { opened.forEach(l => l({ languageId, uri: { scheme, fsPath: path } })); await Bun.sleep(0); },
		async grant() { workspace.isTrusted = true; granted.forEach(l => l()); await Bun.sleep(0); },
	};
}

test('the first source file of an Xcode project asks for the build server, once', async () => {
	const w = start();
	await w.open('/w/README.md', 'markdown');
	expect(w.calls).toEqual([]);
	await Promise.all([w.open('/w/App/A.swift'), w.open('/w/App/B.m', 'objective-c')]);
	await w.open('/w/App/C.swift');
	expect(w.calls).toMatchObject([{ workspaceRoot: '/w', xcworkspace: APP, scheme: 'App' }]);
});

test('a folder with a server, a file elsewhere and a project of another folder are left alone', async () => {
	for (const marker of ['/w/buildServer.json', '/w/Package.swift', '/w/App/compile_commands.json']) {
		const w = start({ markers: [marker] });
		await w.open('/w/App/A.swift');
		expect(w.calls).toEqual([]);
	}
	const w = start({ container: '/other/App.xcodeproj' });
	await w.open('/w/A.swift');
	await w.open('/outside/A.swift');
	await w.open('/w/A.swift', 'swift', 'git');
	expect(w.calls).toEqual([]);
});

test('a file of a package does not stop the project around it', async () => {
	const w = start({ markers: ['/w/Core/Package.swift'] });
	await w.open('/w/Core/Sources/A.swift');
	expect(w.calls).toEqual([]);
	await w.open('/w/App/A.swift');
	expect(w.calls).toHaveLength(1);
});

test('trust and a project that appears later are waited for', async () => {
	const w = start({ trusted: false, container: undefined, docs: [{ languageId: 'swift', uri: { scheme: 'file', fsPath: '/w/A.swift' } }] });
	await Bun.sleep(0);
	w.state.container = APP;
	expect(w.calls).toEqual([]);
	await w.grant();
	expect(w.calls).toHaveLength(1);
	const late = start({ container: undefined });
	await late.open('/w/A.swift');
	late.state.container = APP;
	await late.open('/w/B.swift');
	expect(late.calls).toHaveLength(1);
});
