'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

/** Writes `files` (path to text or object) under a new temporary folder with `home` and `project` in it. */
function fixture(files = {}) {
	const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'permissions-')));
	const home = path.join(base, 'home');
	const root = path.join(base, 'project');
	fs.mkdirSync(home);
	fs.mkdirSync(root);
	const write = (name, content) => {
		const file = name.startsWith('~/') ? path.join(home, name.slice(2)) : path.join(root, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, undefined, '\t'));
		return file;
	};
	for (const [name, content] of Object.entries(files)) {
		write(name, content);
	}
	return { base, home, root, write, env: { home, managed: path.join(base, 'managed.json'), trusted: true }, remove: () => fs.rmSync(base, { recursive: true, force: true }) };
}

module.exports = { fixture };
