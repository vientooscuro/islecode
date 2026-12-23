'use strict';
// How an agent starts the bridge to this IsleCode: the command line launcher of the package with `mcp`.
const fs = require('fs');
const path = require('path');

/** The user data folder a file of an extension's global storage is in, also in a profile of its own. */
function userData(storage, at) {
	const end = storage.lastIndexOf(`${at.sep}User${at.sep}`);
	return end > 0 ? storage.slice(0, end) : undefined;
}

/**
 * `{ command, args, env }` of the stdio server. Throws with the reason when an agent could not start it later.
 * `appRoot` is the app's resources, `storage` this extension's global storage.
 */
function launcher({ appRoot, storage, home, platform = process.platform, exists = fs.existsSync, read = file => fs.readFileSync(file, 'utf8') }) {
	const at = platform === 'win32' ? path.win32 : path.posix;
	if (/\/AppTranslocation\/|^\/Volumes\//.test(appRoot)) {
		throw new Error('it runs from a temporary place. Move it to Applications and start it from there');
	}
	if (/\/\.mount_/.test(appRoot)) {
		throw new Error('an AppImage runs from a new folder each time, which no configuration can name. Install another package of it');
	}
	const product = JSON.parse(read(at.join(appRoot, 'product.json')));
	const args = ['mcp'];
	const data = storage && userData(storage, at);
	// Another instance than the usual one has a socket of its own.
	if (data && product.dataFolderName && data !== at.join(home, product.dataFolderName)) {
		args.push('--user-data-dir', data);
	}
	// The packages keep it in different places (port/tools/macos/package-app, package-linux, package-windows).
	const root = at.join(appRoot, '..', '..');
	if (platform === 'win32') {
		const command = at.join(root, `${product.applicationName}.exe`);
		// bin\code.cmd needs a shell, which agents do not start a server in. This is what it runs.
		if (exists(command)) {
			return { command, args: [at.join(appRoot, 'out', 'cli.js'), ...args], env: { ELECTRON_RUN_AS_NODE: '1' } };
		}
	}
	const command = platform === 'win32' ? undefined : [at.join(appRoot, 'bin', 'code'), at.join(root, 'bin', String(product.applicationName))].find(exists);
	if (!command) {
		throw new Error('this build has no command line launcher');
	}
	return { command, args, env: {} };
}

module.exports = { launcher };
