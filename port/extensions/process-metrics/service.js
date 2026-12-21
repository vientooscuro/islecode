'use strict';
const path = require('node:path');
const vscode = require('vscode');

const local = () => vscode.workspace.isTrusted && !vscode.env?.remoteName;
const processName = program => path.basename(program).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 128);

// Both built-ins run in the same extension host. Share one provider even if a
// plain launch opens Process before an Xcode project is discovered.
const clients = new Map();
const appleEnv = () => clients.get('xcode');
let shared;

function connect(env, owner = 'xcode') {
	if (clients.get(owner) === env) return;
	clients.set(owner, env);
	env.metrics = shared;
	env.context.subscriptions.push({ dispose() {
		if (clients.get(owner) !== env) return;
		clients.delete(owner);
		env.metrics = undefined;
		if (clients.size) shared?.release(owner);
		else {
			shared?.dispose();
			shared = undefined;
		}
	} });
}

function controller(env) {
	if (clients.get('process') !== env) connect(env);
	if (!shared) {
		shared = require('../xcode/lib/metrics-controller').register(env);
		for (const client of clients.values()) client.metrics = shared;
	}
	return shared;
}

async function showProcess(env, target) {
	controller(env).monitor(target);
	await vscode.commands.executeCommand('workbench.view.debug');
	await vscode.commands.executeCommand('rscode.xcode.process.focus');
}

module.exports = { connect, controller, appleEnv, local, processName, showProcess };
