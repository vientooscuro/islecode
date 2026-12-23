// Which sweetpad CLI SweetPad runs: `configured` (its setting sweetpad.debugger.cliPath), else the one in this
// extension's cli folder (port/product.json). fetch-builtin-extensions copies this file beside SweetPad's bundle and
// makes the bundle's lookup ask it first; without an answer the bundle looks on PATH, as upstream.
'use strict';
const { accessSync, constants, mkdirSync, readlinkSync, renameSync, statSync, symlinkSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');

const isExecutable = path => {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
};

const readLink = path => {
	try {
		return readlinkSync(path);
	} catch {
		return undefined;
	}
};

module.exports = (configured, state = process.env.XDG_STATE_HOME || join(homedir(), '.local/state')) => {
	if (configured && isExecutable(configured)) {
		return configured;
	}
	const cli = join(__dirname, '../cli/sweetpad');
	if (!isExecutable(cli)) {
		return undefined;
	}
	// buildServer.json keeps this path in the user's repository. A link in SweetPad's state folder, where the file's
	// --config points too, outlives a move of the app and App Translocation, which changes its path at each start.
	// It leads to sweetpad-launch.sh, which puts a cache in front of the build server and else runs the CLI.
	const folder = join(state, 'sweetpad/rscode');
	const launcher = join(folder, 'sweetpad');
	const script = join(__dirname, '../cli/launch');
	const target = isExecutable(script) ? script : cli;
	if (readLink(launcher) === target) {
		return launcher;
	}
	try {
		mkdirSync(folder, { recursive: true });
		const next = `${launcher}.${process.pid}`;
		symlinkSync(target, next);
		renameSync(next, launcher);
		return launcher;
	} catch {
		return cli;
	}
};
