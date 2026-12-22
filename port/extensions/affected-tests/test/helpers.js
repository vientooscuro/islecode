'use strict';
// Synthetic projects: in memory for the selectors, on disk with git for the rest.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { after } = require('node:test');

const made = [];
const temporary = prefix => {
	made.push(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))));
	return made.at(-1);
};
after(() => made.splice(0).forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));

function write(root, files) {
	for (const [file, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), text);
	}
}

/** `files` is the tree, `changed` the changed paths ('-x' is a deletion), `tools` the fake output of each program. */
function project(files, changed, { tools = {}, installed = [] } = {}) {
	const root = temporary('affected-');
	write(root, Object.fromEntries(installed.map(file => [file, ''])));
	const calls = [];
	const list = changed.map(file => (file.startsWith('-') ? { path: file.slice(1), deleted: true } : { path: file, deleted: false }));
	return {
		root,
		realRoot: root,
		base: 'abcdef0123456789',
		calls,
		files: new Set(Object.keys(files)),
		changed: list,
		read: file => files[file] ?? null,
		exec: async (command, args, options) => {
			calls.push({ command, args, options });
			return tools[command](root, options);
		},
	};
}

function repository(files) {
	const root = temporary("affected it's ");
	const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
	git('init', '-q', '-b', 'main');
	write(root, files);
	git('add', '-A');
	git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'one');
	return { root, git, write: more => write(root, more) };
}

module.exports = { project, repository };
