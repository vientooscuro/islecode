import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { stateFolder } from './sweetpad-state.fixture.ts';
const { configPath, serverConfig } = require('./sweetpad-config.js');

let root: string;
let state: ReturnType<typeof stateFolder>;
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), 'sweetpad-config-')));
	state = stateFolder();
});
afterEach(() => {
	state.remove();
	rmSync(root, { recursive: true, force: true });
});

const server = (config: string, name = 'sweetpad') => writeFileSync(join(root, 'buildServer.json'), JSON.stringify({ name, argv: ['sweetpad', 'bsp', 'serve', '--config', config] }));
const config = (path: string, workspacePath = root) => writeFileSync(path, JSON.stringify({ workspacePath, projectPath: join(root, 'App.xcodeproj') }));

test("the config is read from the workspace's own folder in SweetPad's state", async () => {
	const path = state.config(root);
	config(path);
	server(path);
	expect(await serverConfig(root)).toEqual({ workspacePath: root, projectPath: join(root, 'App.xcodeproj') });
});

test('without XDG_STATE_HOME the state is in the home folder', () => {
	delete process.env.XDG_STATE_HOME;
	expect(configPath('/w')).toBe(join(homedir(), '.local/state/sweetpad/projects', '71a0bcb0142e', 'bsp.json'));
});

test('a config outside that folder, of another workspace, of another server or behind a symlink is refused', async () => {
	const own = state.config(root);
	const cases: Record<string, () => void> = {
		'in the workspace': () => {
			mkdirSync(join(root, '.sweetpad'));
			config(join(root, '.sweetpad/bsp.json'));
			server(join(root, '.sweetpad/bsp.json'));
		},
		'folder of another workspace': () => {
			const other = state.config('/other');
			config(other);
			server(other);
		},
		'another workspace in the own folder': () => { config(own, '/other'); server(own); },
		'another server': () => { config(own); server(own, 'other'); },
		'symlink': () => { config(own); renameSync(own, join(root, 'real.json')); symlinkSync(join(root, 'real.json'), own); server(own); },
	};
	for (const [name, prepare] of Object.entries(cases)) {
		prepare();
		expect([name, await serverConfig(root)]).toEqual([name, undefined]);
	}
});
