// The bsp.json of a workspace's SweetPad build server. SweetPad keeps it in its state folder and names it in
// buildServer.json. That file is in the user's repository, so only the path SweetPad itself would write is accepted.
// fetch-builtin-extensions copies this file beside the bundles of SweetPad and swift-vscode.
'use strict';
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { homedir } = require('node:os');
const { join } = require('node:path');

/** The text of a small regular file, never through a symlink. */
async function text(path) {
	const stat = await fs.lstat(path);
	if (stat.isFile() && stat.size < 1024 * 1024) return fs.readFile(path, 'utf8');
}

const json = async path => JSON.parse(await text(path) ?? 'null');

/** As in SweetPad 0.2.21: a folder per workspace path, read at each call. */
function configPath(root) {
	const state = process.env.XDG_STATE_HOME || join(homedir(), '.local/state');
	return join(state, 'sweetpad/projects', createHash('sha1').update(root).digest('hex').slice(0, 12), 'bsp.json');
}

async function serverConfig(root) {
	const server = await json(join(root, 'buildServer.json'));
	const path = configPath(root);
	if (server?.name !== 'sweetpad' || !Array.isArray(server.argv) || server.argv.at(-2) !== '--config' || server.argv.at(-1) !== path) return;
	const config = await json(path);
	if (config?.workspacePath === root) return config;
}

module.exports = { configPath, serverConfig, text };
