'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { launcher } = require('../lib/launcher');

const product = JSON.stringify({ applicationName: 'islecode', dataFolderName: '.islecode' });
const start = (options, ...files) => launcher({ home: '/home/ann', read: () => product, exists: file => files.includes(file), ...options });

test('each package has its own launcher', () => {
	const mac = '/Applications/IsleCode.app/Contents/Resources/app';
	assert.deepStrictEqual(start({ appRoot: mac, platform: 'darwin' }, `${mac}/bin/code`), { command: `${mac}/bin/code`, args: ['mcp'], env: {} });
	assert.deepStrictEqual(start({ appRoot: '/usr/share/islecode/resources/app', platform: 'linux' }, '/usr/share/islecode/bin/islecode').command, '/usr/share/islecode/bin/islecode');
	const windows = 'C:\\Program Files\\IsleCode\\resources\\app';
	assert.deepStrictEqual(start({ appRoot: windows, platform: 'win32', home: 'C:\\Users\\Ann' }, 'C:\\Program Files\\IsleCode\\islecode.exe'), {
		command: 'C:\\Program Files\\IsleCode\\islecode.exe',
		args: [`${windows}\\out\\cli.js`, 'mcp'],
		env: { ELECTRON_RUN_AS_NODE: '1' },
	});
});

test('user data that is not the usual one is named', () => {
	const appRoot = '/opt/islecode/resources/app';
	const args = storage => start({ appRoot, storage, platform: 'linux' }, '/opt/islecode/bin/islecode').args;
	assert.deepStrictEqual(args('/home/ann/.islecode/User/globalStorage/rscode.mcp-servers'), ['mcp']);
	assert.deepStrictEqual(args('/home/ann/.islecode/User/profiles/1a/globalStorage/rscode.mcp-servers'), ['mcp']);
	assert.deepStrictEqual(args('/srv/User/data/User/globalStorage/rscode.mcp-servers'), ['mcp', '--user-data-dir', '/srv/User/data']);
	assert.deepStrictEqual(args(undefined), ['mcp']);
});

test('a place that is gone tomorrow is refused', () => {
	for (const appRoot of ['/private/var/folders/x/AppTranslocation/1/d/IsleCode.app/Contents/Resources/app', '/Volumes/IsleCode/IsleCode.app/Contents/Resources/app']) {
		assert.throws(() => start({ appRoot, platform: 'darwin' }, `${appRoot}/bin/code`), /Applications/);
	}
	assert.throws(() => start({ appRoot: '/tmp/.mount_Isle/resources/app', platform: 'linux' }, '/tmp/.mount_Isle/bin/islecode'), /AppImage/);
	assert.throws(() => start({ appRoot: '/src/vscode', platform: 'darwin' }), /no command line launcher/);
});
