'use strict';
// What the project's shell would run: the PATH's program, run in the project folder only when it is a version
// manager's shim (that is how the shim picks). A program inside the workspace is never run.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { inside } = require('./files');
const { run } = require('./run');
const { parts, pad } = require('./versions');

const COMMANDS = { node: ['node'], npm: ['npm'], pnpm: ['pnpm'], yarn: ['yarn'], bun: ['bun'], python: ['python3', 'python'], ruby: ['ruby'], go: ['go'], rust: ['rustc'], java: ['java'], dotnet: ['dotnet'], xcode: ['xcodebuild'], docker: ['docker'], uv: ['uv'] };
const ARGS = { go: ['version'], java: ['-version'], xcode: ['-version'] };
const MANAGERS = [['mise', '/mise/shims/'], ['asdf', '/.asdf/shims/'], ['pyenv', '/.pyenv/shims/'], ['rbenv', '/.rbenv/shims/'], ['volta', '/.volta/'], ['nvm', '/.nvm/'], ['fnm', 'fnm'], ['rustup', '/.cargo/bin/']];
const SHIMS = new Set(['mise', 'asdf', 'pyenv', 'rbenv', 'volta']);
// A package manager run in the project would run what its configuration names (Yarn's yarnPath).
const NEVER_IN_PROJECT = new Set(['npm', 'pnpm', 'yarn', 'bun']);

const PROBE_ENV = {
	COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', COREPACK_ENABLE_NETWORK: '0', COREPACK_ENABLE_PROJECT_SPEC: '0', COREPACK_ENABLE_AUTO_PIN: '0',
	GOTOOLCHAIN: 'local', RUSTUP_AUTO_INSTALL: '0', MISE_EXEC_AUTO_INSTALL: 'false', MISE_NOT_FOUND_AUTO_INSTALL: 'false',
};

function parseVersion(tool, output) {
	if (tool === 'java') {
		const quoted = /version "(?:1\.)?(\d+(?:\.\d+){0,2})/.exec(output)?.[1];
		return quoted && pad(parts(quoted));
	}
	const found = /(\d+\.\d+(?:\.\d+)?)/.exec(output)?.[1];
	return found && pad(parts(found));
}

function createToolchain({ env = process.env, home = os.homedir(), runner = run, platform = process.platform, neutral = os.tmpdir() } = {}) {
	const found = new Map();

	async function find(command, root) {
		const key = `${root}\0${command}`;
		if (found.has(key)) {
			return found.get(key);
		}
		let result;
		const realRoot = await fs.promises.realpath(root).catch(() => root);
		const extensions = platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
		for (const directory of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
			if (!path.isAbsolute(directory) || inside(directory, root) || inside(directory, realRoot)) {
				continue;
			}
			for (const extension of extensions) {
				const file = path.join(directory, command + extension);
				try {
					await fs.promises.access(file, fs.constants.X_OK);
					const real = await fs.promises.realpath(file);
					if (!inside(real, realRoot) && (await fs.promises.stat(real)).isFile()) {
						result = { path: file, real };
					}
				} catch {
					// Not here.
				}
				if (result) {
					break;
				}
			}
			if (result) {
				break;
			}
		}
		found.set(key, result);
		return result;
	}

	const managerOf = file => MANAGERS.find(([, marker]) => file.replaceAll('\\', '/').includes(marker))?.[0];

	async function locate(tool, root) {
		for (const command of COMMANDS[tool] ?? []) {
			const at = await find(command, root);
			if (at) {
				return { ...at, command, manager: managerOf(at.path), corepack: at.real.includes('corepack') };
			}
		}
		return undefined;
	}

	const exec = (file, args, cwd, signal) => runner(file, args, { cwd, env: { ...env, ...PROBE_ENV }, timeout: 5000, signal, maxBuffer: 64 * 1024 });

	async function probe(tool, root, signal) {
		const at = await locate(tool, root);
		if (!at) {
			return undefined;
		}
		const cwd = SHIMS.has(at.manager) && !NEVER_IN_PROJECT.has(tool) ? root : neutral;
		const result = await exec(at.path, ARGS[tool] ?? ['--version'], cwd, signal);
		const version = result.ok ? parseVersion(tool, `${result.stdout}\n${result.stderr}`) : undefined;
		const error = version ? undefined : result.timedOut ? 'the version check timed out' : result.stderr.trim().split('\n')[0]?.replaceAll(home, '~').slice(0, 200) || 'it printed no version';
		return { ...at, version, error };
	}

	// The installed versions a list command prints, run outside the project.
	async function listed(tool, args, root, signal) {
		const at = await find(tool, root);
		if (!at) {
			return undefined;
		}
		const result = await exec(at.path, args, neutral, signal);
		return result.ok ? result.stdout.split('\n').map(line => line.trim()).filter(Boolean) : undefined;
	}

	const entries = directory => fs.promises.readdir(directory).catch(() => []);
	const versionsIn = async directory => (await entries(directory)).map(name => parts(name)).filter(given => given?.length === 3);

	// Which managers are here and which versions of the tool each has, for the fix to offer.
	async function managers(tool, root) {
		const mise = env.MISE_DATA_DIR || path.join(home, '.local/share/mise');
		const asdf = env.ASDF_DATA_DIR || path.join(home, '.asdf');
		const list = [];
		const add = async (name, present, directory) => {
			if (present) {
				list.push({ name, versions: directory ? await versionsIn(directory) : [] });
			}
		};
		const has = async directory => (await fs.promises.stat(directory).catch(() => undefined))?.isDirectory() ?? false;
		const inPath = async command => !!(await find(command, root));
		const asdfName = { node: 'nodejs', go: 'golang' }[tool] ?? tool;
		await add('mise', await inPath('mise'), path.join(mise, 'installs', tool));
		await add('asdf', await inPath('asdf'), path.join(asdf, 'installs', asdfName));
		if (tool === 'node') {
			const nvm = env.NVM_DIR || path.join(home, '.nvm');
			await add('nvm', await has(nvm), path.join(nvm, 'versions/node'));
			const fnm = [env.FNM_DIR, path.join(home, '.local/share/fnm'), path.join(home, 'Library/Application Support/fnm')].filter(Boolean);
			let directory;
			for (const candidate of fnm) {
				if (await has(path.join(candidate, 'node-versions'))) {
					directory = path.join(candidate, 'node-versions');
					break;
				}
			}
			await add('fnm', await inPath('fnm') || !!directory, directory);
			await add('volta', await inPath('volta'), path.join(home, '.volta/tools/image/node'));
		}
		if (tool === 'python') {
			await add('pyenv', await inPath('pyenv'), path.join(env.PYENV_ROOT || path.join(home, '.pyenv'), 'versions'));
		}
		if (tool === 'ruby') {
			await add('rbenv', await inPath('rbenv'), path.join(env.RBENV_ROOT || path.join(home, '.rbenv'), 'versions'));
		}
		return list;
	}

	// Whether the user's shell switches versions on `cd`, from the user's own startup files (never the project's).
	async function switchesOnCd() {
		for (const file of ['.zshrc', '.zprofile', '.bashrc', '.bash_profile', '.config/fish/config.fish']) {
			const text = await fs.promises.readFile(path.join(env.ZDOTDIR || home, file), 'utf8').catch(() => '');
			if (text.split('\n').some(line => !line.trim().startsWith('#') && (line.includes('--use-on-cd') || line.includes('load-nvmrc')))) {
				return true;
			}
		}
		return false;
	}

	return { locate, probe, listed, managers, switchesOnCd, platform };
}

module.exports = { createToolchain, parseVersion };
