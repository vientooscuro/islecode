'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

// A scratch workspace and home: a value is a file's text, `{ link }` a symbolic link.
function scratch(files, homeFiles = {}) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-instructions-'));
	const root = path.join(base, 'ws');
	const home = path.join(base, 'home');
	for (const [dir, list] of [[root, files], [home, homeFiles]]) {
		fs.mkdirSync(dir, { recursive: true });
		for (const [name, content] of Object.entries(list)) {
			const file = path.join(dir, name);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			if (typeof content === 'string') {
				fs.writeFileSync(file, content);
			} else {
				fs.symlinkSync(content.link, file);
			}
		}
	}
	return { base, root, home, remove: () => fs.rmSync(base, { recursive: true, force: true }) };
}

module.exports = { scratch };
