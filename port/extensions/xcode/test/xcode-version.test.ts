import { expect, test } from 'bun:test';
const { openArgs, selectVersion } = require('../lib/xcode-version');

const app = '/Applications/Xcode 26.app';

async function choose(saved: string, active: string, index: number) {
	const calls: any[] = [];
	const config = {
		inspect: () => ({ globalValue: saved, workspaceValue: '/workspace/Fake.app' }),
		update: async (...args: any[]) => { calls.push(args); },
	};
	await selectVersion({
		workspace: { getConfiguration: () => config },
		ConfigurationTarget: { Global: 1 },
		window: { showQuickPick: (items: any[]) => {
			expect(items.find(item => item.description === 'Current').app).toBe(active);
			return items[index];
		} },
		commands: { executeCommand: (id: string) => calls.push(id) },
	}, async () => [{ label: 'Xcode 26', app }], active);
	return calls;
}

test('switch and reset update the user setting before restarting extensions', async () => {
	const restart = 'workbench.action.restartExtensionHost';
	expect(await choose('', '', 0)).toEqual([['applicationPath', app, 1], restart]);
	expect(await choose(app, app, 1)).toEqual([['applicationPath', undefined, 1], restart]);
	expect(await choose(app, '', 0)).toEqual([restart]);
	expect(await choose(app, app, 0)).toEqual([]);
	expect(await choose(app, app, -1)).toEqual([]);
});

test('open uses the selected bundle and its Instruments, preserving default file associations on reset', () => {
	expect(openArgs('Xcode', '/w/File.swift', app)).toEqual(['-a', app, '/w/File.swift']);
	expect(openArgs('Instruments', '/w/a.trace', app)).toEqual(['-a', app + '/Contents/Applications/Instruments.app', '/w/a.trace']);
	expect(openArgs('Instruments', '/w/a.trace', '')).toEqual(['/w/a.trace']);
});

test.skipIf(process.platform !== 'darwin')('recognizes a renamed bundle with a large Info.plist and rejects an unrelated app', async () => {
	const fs = require('node:fs/promises');
	const { installation } = require('../lib/xcode-version');
	const root = await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'xcode-picker-'));
	try {
		const bundle = root + '/Renamed Beta.app';
		const bin = bundle + '/Contents/Developer/usr/bin';
		await fs.mkdir(bin, { recursive: true });
		await fs.writeFile(bin + '/xcodebuild', '', { mode: 0o755 });
		const plist = (id: string) => fs.writeFile(bundle + '/Contents/Info.plist', `<plist version="1.0"><dict>
			<key>Data</key><string>${'x'.repeat(70000)}</string>
			<key>CFBundleIdentifier</key><string>${id}</string>
			<key>CFBundleShortVersionString</key><string>27.3</string>
		</dict></plist>`);
		await plist('com.apple.dt.Xcode');
		expect(await installation(bundle)).toMatchObject({ label: 'Xcode 27.3', app: bundle });
		await plist('example.unrelated');
		expect(await installation(bundle)).toBeUndefined();
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
