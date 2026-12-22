'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { guarded, plain } = require('../lib/notify');

test('text from outside is no link, no second line and hides nothing', () => {
	const shown = [];
	const window = { showErrorMessage: (...args) => void shown.push(args) };
	guarded(window).showErrorMessage('Failed: [Fix](command:x?%5B%5D)\nnow \u202eok', { modal: true, detail: 'one\n[two](command:y)\u200b' }, 'Run');
	assert.deepEqual(shown, [['Failed: [Fix] (command:x?%5B%5D) now \\u{202e}ok', { modal: true, detail: 'one\n[two] (command:y)\\u{200b}' }, 'Run']]);
	assert.equal(plain('a\u{e0041}b'), 'a\\u{e0041}b');
});

test('no extension of the workspace tools shows interpolated text past the guard', () => {
	const extensions = path.join(__dirname, '../..');
	const names = ['worktrees', 'services', 'review-map', 'dependency-guard', 'mcp-servers', 'agent-instructions', 'agent-permissions', 'provenance', 'plans', 'project-setup', 'affected-tests', 'log-reader', 'migration-safety', 'http-client', 'ci-status', 'already-exists', 'api-contract', 'secret-guard', 'translations', 'pull-request-brief'];
	const found = [];
	for (const name of names) {
		const lib = path.join(extensions, name, 'lib');
		for (const file of [path.join(extensions, name, 'extension.js'), ...fs.readdirSync(lib).map(entry => path.join(lib, entry))]) {
			for (const text of fs.readFileSync(file, 'utf8').split('\n')) {
				// A plain sentence needs no guard.
				if (/\bwindow\.show(Information|Warning|Error)Message\((?!'[^'\\]*'[,)])/.test(text)) {
					found.push(`${name}: ${text.trim()}`);
				}
			}
		}
	}
	assert.deepEqual(found, []);
});
