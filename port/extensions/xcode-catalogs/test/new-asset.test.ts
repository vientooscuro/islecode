import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newAsset, writeAssetFile } from '../new-asset.js';

let temp: string;
let root: string;
let group: string;
const uri = (path: string, scheme = 'file') => ({ scheme, path, fsPath: path });

beforeEach(() => {
	temp = mkdtempSync(join(tmpdir(), 'asset-create-'));
	root = join(temp, 'Project');
	group = join(root, 'Art.xcassets', 'Buttons');
	mkdirSync(group, { recursive: true });
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

function host() {
	const state = {
		errors: [] as string[], opened: [] as unknown[][], folders: [] as string[], edits: [] as any[],
		input: (): unknown => 'Logo', choice: 'imageset', accept: true,
	};
	const api = {
		Uri: { joinPath: (target: ReturnType<typeof uri>, name: string) => uri(join(target.path, name), target.scheme) },
		WorkspaceEdit: class {
			createFile(target: ReturnType<typeof uri>, options: unknown) {
				state.edits.push({ target, options });
			}
		},
		workspace: {
			getWorkspaceFolder: () => ({ uri: uri(root) }),
			applyEdit: () => state.accept,
			fs: {
				readDirectory: async () => [],
				createDirectory: (target: ReturnType<typeof uri>) => state.folders.push(target.path),
			},
		},
		window: {
			showErrorMessage: (message: string) => state.errors.push(message),
			showQuickPick: () => ({ kind: state.choice }),
			showInputBox: () => state.input(), // Deliberately bypass validateInput.
		},
		commands: { executeCommand: (...args: unknown[]) => state.opened.push(args) },
	};
	return { api, state };
}

test('creating a local asset writes a complete model and opens that exact set', async () => {
	const { api, state } = host();
	state.choice = 'appiconset';
	await newAsset(uri(group), api);
	const contents = join(group, 'Logo.appiconset', 'Contents.json');
	expect(JSON.parse(readFileSync(contents, 'utf8')).images[0].size).toBe('1024x1024');
	expect(state.opened).toEqual([['vscode.openWith', uri(contents), 'rscode.xcassets']]);
	expect(state.errors).toEqual([]);
	expect(state.edits).toEqual([]);
});

test('cancel, forged picker values and attempts to create sets inside other sets do not write', async () => {
	const { api, state } = host();
	state.input = () => undefined;
	await newAsset(uri(group), api);
	expect(state.errors).toEqual([]);
	for (const invalid of ['../Escape', ' name ', 'a:b', 12]) {
		state.input = () => invalid;
		await newAsset(uri(group), api);
	}
	state.input = () => 'Image';
	state.choice = 'imageset/elsewhere';
	await newAsset(uri(group), api);
	expect(readdirSync(group)).toEqual([]);
	expect(existsSync(join(group, '..', 'Escape.imageset'))).toBeFalse();
	const set = join(group, 'Label.imageset');
	mkdirSync(set);
	state.choice = 'colorset';
	await newAsset(uri(set), api);
	expect(readdirSync(set)).toEqual([]);
	expect(state.errors).toHaveLength(6);
	expect(state.opened).toEqual([]);
});

test('the dialog rechecks collisions, directory identity and links after the user types', async () => {
	const { api, state } = host();
	const existing = join(group, 'logo.imageset');
	state.input = () => {
		mkdirSync(existing);
		writeFileSync(join(existing, 'Contents.json'), 'keep');
		return 'Logo';
	};
	await newAsset(uri(group), api);
	expect(state.errors.at(-1)).toContain('already exists');
	expect(readFileSync(join(existing, 'Contents.json'), 'utf8')).toBe('keep');
	state.input = () => {
		renameSync(group, join(root, 'Moved'));
		mkdirSync(group);
		return 'Test';
	};
	await newAsset(uri(group), api);
	expect(readdirSync(group)).toEqual([]);
	const outside = join(temp, 'Outside');
	mkdirSync(outside);
	state.input = () => {
		renameSync(group, join(root, 'MovedAgain'));
		symlinkSync(outside, group);
		return 'Test';
	};
	await newAsset(uri(group), api);
	expect(readdirSync(outside)).toEqual([]);
	expect(state.errors).toHaveLength(3);
	expect(state.opened).toEqual([]);
});

test('racing imports never replace a winning file, including an unlinked symlink target', async () => {
	const { api } = host();
	const set = join(group, 'Logo.imageset');
	mkdirSync(set);
	const target = uri(join(set, 'logo.png'));
	const results = await Promise.allSettled(['first', 'second'].map(value => writeAssetFile(target, Buffer.from(value), api)));
	expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
	const winner = results[0].status === 'fulfilled' ? 'first' : 'second';
	expect(readFileSync(target.fsPath, 'utf8')).toBe(winner);
	await expect(writeAssetFile(target, Buffer.from('third'), api)).rejects.toThrow('already exists');
	expect(readFileSync(target.fsPath, 'utf8')).toBe(winner);
	const linked = uri(join(set, 'linked.png'));
	const missing = join(temp, 'missing.png');
	symlinkSync(missing, linked.fsPath);
	await expect(writeAssetFile(linked, Buffer.from('new'), api)).rejects.toThrow();
	expect(existsSync(missing)).toBeFalse();
});

test('external folders, symlink parents, forged file URIs and non-image targets are rejected', async () => {
	const { api } = host();
	const outside = join(temp, 'Other.appiconset');
	mkdirSync(outside);
	const link = join(group, 'Other.appiconset');
	symlinkSync(outside, link);
	const set = join(group, 'Icon.appiconset');
	mkdirSync(set);
	for (const target of [
		uri(join(outside, 'outside.png')), uri(join(link, 'escaped.png')), uri(join(set, 'Contents.json')),
		uri(join(set, 'a:b.png')), { ...uri(join(set, 'network.png')), authority: 'remote' },
		{ ...uri(join(set, 'icon.png')), fsPath: join(outside, 'icon.png') },
	]) await expect(writeAssetFile(target, new Uint8Array([1]), api)).rejects.toThrow();
	expect(readdirSync(set)).toEqual([]);
	expect(readdirSync(outside)).toEqual([]);
});

test('other file systems receive create-only workspace edits and failure never opens a file', async () => {
	const { api, state } = host();
	const folder = uri('/Art.xcassets', 'memory');
	const meta = uri('/Art.xcassets/Logo.imageset/Contents.json', 'memory');
	await newAsset(folder, api);
	expect(state.folders).toEqual(['/Art.xcassets/Logo.imageset']);
	expect(state.edits[0]).toEqual({ target: meta, options: { contents: expect.any(Uint8Array), overwrite: false, ignoreIfExists: false } });
	expect(JSON.parse(new TextDecoder().decode(state.edits[0].options.contents)).images).toHaveLength(3);
	expect(state.opened).toEqual([['vscode.openWith', meta, 'rscode.xcassets']]);
	state.accept = false;
	await newAsset(folder, api);
	expect(state.errors).toHaveLength(1);
	expect(state.opened).toHaveLength(1);
	const image = uri('/Art.xcassets/Logo.imageset/Logo.png', 'memory');
	const bytes = new Uint8Array([1, 2]);
	await expect(writeAssetFile(image, bytes, api)).rejects.toThrow();
	expect(state.edits.at(-1)).toEqual({ target: image, options: { contents: bytes, overwrite: false, ignoreIfExists: false } });
});
