'use strict';
// Guard of the window's startup: a built-in extension of the port gains no eager activation without a reason here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

/** Extension folder: why it must run before the person asks for it. */
const EAGER = {
	'affected-tests': 'restores the status of the last test run; loads its modules on first use',
	'agent-permissions': 'badge for a hook or rule a pull brought in, which a person must see',
	'app-log': 'a Swift package has no Xcode extension to activate it, and output of its first Run is buffered',
	'ci-status': 'status of the branch and a notification of a failed run',
	databases: 'the object tree of a database project; one exact path, no search',
	'dependency-guard': 'badge for a new package a person must check; scans after startup',
	'dotenv-intellisense': 'completion of variables, which has no activation event of its own',
	'frame-budget': 'as app-log',
	'ios-environment': 'status bar error for a broken Apple toolchain or a full disk',
	xcode: 'the one search of the folder for an Xcode project; it activates its companions',
	'xcode-previews': 'as app-log',
	'zed-support': 'starts the servers of installed Zed extensions; loads its language client with the first one',
};
/** Each glob is a walk of the whole folder at startup, one per extension. */
const MAY_SEARCH = new Set(['xcode']);

const eager = event => event === '*' || event === 'onStartupFinished' || event.startsWith('workspaceContains:');
const searches = event => event.startsWith('workspaceContains:') && /[*?{[]/.test(event);
const events = new Map(fs.readdirSync(__dirname, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => {
	const manifest = path.join(__dirname, entry.name, 'package.json');
	return [entry.name, fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')).activationEvents ?? [] : []];
}));

test('only the listed built-ins activate at startup', () => {
	const found = [...events].filter(([, list]) => list.some(eager)).map(([name]) => name);
	assert.deepEqual(found.sort(), Object.keys(EAGER).sort());
});

test('only Xcode searches the folder to activate', () => {
	const found = [...events].filter(([, list]) => list.some(searches)).map(([name]) => name);
	assert.deepEqual(found, [...MAY_SEARCH]);
});

test('Xcode activates companions that exist', () => {
	const source = fs.readFileSync(path.join(__dirname, 'xcode', 'extension.js'), 'utf8');
	const companions = source.match(/const COMPANIONS = \[([^\]]*)\]/)[1].match(/[\w.-]+/g);
	const ids = [...events.keys()].map(name => path.join(__dirname, name, 'package.json')).filter(file => fs.existsSync(file))
		.map(file => JSON.parse(fs.readFileSync(file, 'utf8'))).map(manifest => `${manifest.publisher}.${manifest.name}`);
	assert.deepEqual(companions.filter(id => !ids.includes(id)), []);
});
