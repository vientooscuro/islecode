'use strict';
// Temporary repositories and a fake tool resolver.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const scratch = [];
// Git and the checks see an empty home, never the machine's.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'project-setup-home-'));
const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

function folder(files = {}) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-setup-')));
	scratch.push(root);
	write(root, files);
	return root;
}

function write(root, files) {
	for (const [name, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), text);
	}
}

const git = (cwd, ...args) => childProcess.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, env, stdio: 'pipe' });

function repository(files) {
	const root = folder(files);
	git(root, 'init', '-q', '-b', 'main');
	git(root, 'add', '-A');
	git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
	return root;
}

function clean() {
	for (const root of scratch.splice(0)) {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

// `versions`: tool to the version the shell would run; a string error for a tool that fails; absent: not installed.
function toolchain(versions = {}, { managers = [], lists = {}, platform = 'darwin', onCd = false, calls = [] } = {}) {
	const at = tool => versions[tool] === undefined ? undefined : { path: `/fake/${tool}`, real: `/fake/${tool}` };
	return {
		platform,
		locate: async tool => at(tool),
		probe: async tool => {
			calls.push(tool);
			const value = versions[tool];
			return value === undefined ? undefined : /^\d/.test(value) ? { ...at(tool), version: value.split('.').map(Number) } : { ...at(tool), error: value };
		},
		listed: async tool => lists[tool],
		managers: async () => managers,
		switchesOnCd: async () => onCd,
	};
}

module.exports = { home, env, folder, write, repository, git, clean, toolchain };
