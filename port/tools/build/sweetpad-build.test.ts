import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stateFolder } from './sweetpad-state.fixture.ts';

const finish = require('./sweetpad-build.js');
const indexFolder = require('./sweetpad-index.js');
const roots: string[] = [];
const states: ReturnType<typeof stateFolder>[] = [];

afterEach(() => {
	for (const state of states.splice(0).reverse()) state.remove();
	for (const dir of roots.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function put(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'sweetpad-workspace-')));
	roots.push(root);
	const project = join(root, 'Example.xcodeproj');
	mkdirSync(project);
	const derived = join(root, 'build');
	const index = indexFolder(derived, project);
	const state = stateFolder();
	states.push(state);
	const config = state.config(root);
	const build = { workspaceRoot: root, xcworkspace: 'Example.xcodeproj/project.xcworkspace', sdk: 'iphonesimulator', configuration: 'My Debug', shouldBuild: true };
	const clean = { ...build, shouldBuild: false, shouldClean: true };
	const own = (dir: string, path = project) => put(join(dir, 'info.plist'), '<plist><dict><key>WorkspacePath</key>\n<string>' + path + '</string></dict></plist>');
	own(derived);
	put(config, JSON.stringify({ workspacePath: root, projectPath: project, derivedDataPath: index }));
	put(join(root, 'buildServer.json'), JSON.stringify({ name: 'sweetpad', argv: ['sweetpad', 'bsp', 'serve', '--config', config] }));
	const product = 'Build/Products/My Debug-iphonesimulator';
	const file = product + '/Example.swiftmodule/arm64-apple-ios-simulator.swiftmodule';
	return { root, project, derived, index, config, build, clean, own, product, file };
}

test('a successful build makes compiled Swift modules available without sharing a build database', async () => {
	const { build, derived, index, file, product, clean } = fixture();
	put(join(derived, file), 'first');
	put(join(derived, product, 'Example.app/Example'), 'binary');
	put(join(derived, 'Build/Intermediates.noindex/build.db'), 'database');
	put(join(derived, file.replace('My Debug', 'Release')), 'other configuration');
	await finish(build, derived, true);
	expect(readFileSync(join(index, file), 'utf8')).toBe('first');
	expect(existsSync(join(index, product, 'Example.app'))).toBe(false);
	expect(existsSync(join(index, 'Build/Intermediates.noindex'))).toBe(false);
	expect(existsSync(join(index, file.replace('My Debug', 'Release')))).toBe(false);
	put(join(derived, file), 'new symbol');
	await finish(build, derived, true);
	expect(readFileSync(join(index, file), 'utf8')).toBe('new symbol');
	await finish(clean, derived, true);
	expect(existsSync(index)).toBe(false);
	expect(readFileSync(join(derived, file), 'utf8')).toBe('new symbol');
});

test("Clean removes only the current project's isolated index, including one prepared before the first build", async () => {
	const { derived, index, clean, own } = fixture();
	own(index);
	put(join(index, 'Index.noindex', 'DataStore', 'record'), 'data');
	const neighbour = join(derived, 'Index.noindex', 'Sibling');
	put(neighbour, 'keep');
	await finish(clean, derived, true);
	expect(existsSync(index)).toBe(false);
	expect(readFileSync(neighbour, 'utf8')).toBe('keep');
});

test('Clean ignores other workspaces, switched providers, stale BSP paths, symlinks and untrusted projects', async () => {
	for (const kind of ['other', 'ownerless', 'root', 'provider', 'stale', 'symlink', 'parent', 'trust']) {
		const { root, derived, index, clean, own, config } = fixture();
		const real = kind === 'parent' ? join(root, 'linked', 'SweetPad') : kind === 'symlink' ? join(root, 'linked') : index;
		if (kind !== 'ownerless') own(real, kind === 'other' ? join(root, 'Other.xcodeproj') : undefined);
		if (kind === 'root') own(derived, join(root, 'Sibling.xcodeproj'));
		if (kind === 'provider') put(join(root, 'buildServer.json'), '{"name":"another provider"}');
		if (kind === 'stale') put(config, '{"derivedDataPath":"/other"}');
		if (kind === 'parent') symlinkSync(dirname(real), dirname(index));
		if (kind === 'symlink') { mkdirSync(dirname(index)); symlinkSync(real, index); }
		put(join(real, 'record'), 'keep');
		await finish(clean, derived, kind !== 'trust');
		expect([kind, existsSync(join(index, 'record'))]).toEqual([kind, true]);
	}
});

test('a module symlink cannot redirect a build into a sibling directory', async () => {
	const { root, build, file, index, derived, own } = fixture();
	own(index);
	put(join(derived, file), 'compiled');
	const module = dirname(join(index, file));
	const sibling = join(root, 'sibling');
	mkdirSync(dirname(module), { recursive: true });
	mkdirSync(sibling);
	symlinkSync(sibling, module);
	await finish(build, derived, true);
	expect(existsSync(join(sibling, 'arm64-apple-ios-simulator.swiftmodule'))).toBe(false);
});

test('a Catalyst build seeds only its own Swift modules even with matching native products', async () => {
	const { build, derived, index } = fixture();
	const native = 'Build/Products/My Debug/Example.swiftmodule/arm64-apple-macos.swiftmodule';
	const catalyst = 'Build/Products/My Debug-maccatalyst/Example.swiftmodule/arm64-apple-ios-macabi.swiftmodule';
	put(join(derived, native), 'native');
	put(join(derived, catalyst), 'catalyst');
	await finish({ ...build, sdk: 'macosx', catalyst: true }, derived, true);
	expect(readFileSync(join(index, catalyst), 'utf8')).toBe('catalyst');
	expect(existsSync(join(index, native))).toBe(false);
	await finish({ ...build, sdk: 'macosx' }, derived, true);
	expect(readFileSync(join(index, native), 'utf8')).toBe('native');
});
