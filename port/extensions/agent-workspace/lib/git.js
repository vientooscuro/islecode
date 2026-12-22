'use strict';
// The one way the built-in extensions run git: no shell, bounded and cancellable, and nothing that a repository's own
// configuration names is executed. The person's own configuration, system and global, still counts.
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const HARDENED = [
	'--no-pager',
	...[
		'core.fsmonitor=false', 'core.hooksPath=/dev/null', 'core.sshCommand=false', 'core.askPass=false', 'core.quotePath=false', 'color.ui=false',
		'credential.helper=', 'log.showSignature=false', 'gpg.program=false', 'gpg.ssh.program=false', 'gpg.x509.program=false',
		'protocol.allow=never', 'safe.bareRepository=explicit',
	].flatMap(setting => ['-c', setting]),
];
// An empty GIT_ALLOW_PROTOCOL outranks any protocol.<name>.allow of the repository, so no transport starts.
const ENV = { LC_ALL: 'C', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', NoDefaultCurrentDirectoryInExePath: '1' };
const INHERITED = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE'];

// Subcommands that run no filter, merge driver or hook. Any other one has the repository's programs looked up first.
const INERT = new Set(['cat-file', 'check-attr', 'check-ignore', 'cherry', 'commit-tree', 'config', 'for-each-ref', 'grep', 'init', 'log', 'ls-files', 'ls-tree', 'merge-base', 'patch-id', 'remote', 'rev-list', 'rev-parse', 'show', 'symbolic-ref', 'write-tree']);
const FLAGS = {
	diff: ['--no-ext-diff', '--no-textconv'],
	log: ['--no-ext-diff', '--no-textconv', '--no-show-signature'],
	show: ['--no-ext-diff', '--no-textconv', '--no-show-signature'],
	blame: ['--no-textconv'],
};
const MAX_REPOSITORIES = 500;

let configured = [];
let resolved;

function usable(file) {
	try {
		if (!path.isAbsolute(file) || !fs.statSync(file).isFile()) {
			return false;
		}
		fs.accessSync(file, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** The first of `names` in the absolute PATH entries; a name alone could run a program of the current folder. */
function findProgram(names, searchPath = process.env.PATH ?? '') {
	const folders = searchPath.split(path.delimiter).filter(dir => path.isAbsolute(dir));
	return folders.flatMap(dir => [names].flat().map(name => path.join(dir, name))).find(usable);
}

/** The first usable program of the `git.path` setting, else the one of PATH. */
function findGit(setting, searchPath, name = process.platform === 'win32' ? 'git.exe' : 'git') {
	return [setting ?? []].flat().filter(file => typeof file === 'string').find(usable) ?? findProgram(name, searchPath);
}

/** `setting` is the person's own `git.path`, never the workspace's. */
function configure(setting) {
	configured = setting;
	resolved = undefined;
}

function executable() {
	resolved ??= findGit(configured);
	if (!resolved) {
		throw Object.assign(new Error('Git was not found.'), { code: 'ENOENT' });
	}
	return resolved;
}

function environment({ locks, env } = {}) {
	const result = { ...process.env, ...ENV };
	for (const name of INHERITED) {
		delete result[name];
	}
	// Optional locks off: reading a status must not rewrite the index or meet the lock of a running agent.
	if (locks) {
		delete result.GIT_OPTIONAL_LOCKS;
	} else {
		result.GIT_OPTIONAL_LOCKS = '0';
	}
	return Object.assign(result, env);
}

/** Where the subcommand is, after the options of git itself. */
function commandAt(args) {
	let at = 0;
	while (args[at]?.startsWith('-')) {
		at += args[at] === '-c' || args[at] === '-C' ? 2 : 1;
	}
	return at;
}

function execute(cwd, args, options = {}) {
	const { signal, input, timeout = 30_000, maxBuffer = 8 * 1024 * 1024, encoding = 'utf8' } = options;
	return new Promise((resolve, reject) => {
		const child = childProcess.execFile(executable(), [...HARDENED, ...args], { cwd, signal, timeout, maxBuffer, encoding, env: environment(options), windowsHide: true }, (error, stdout, stderr) => {
			if (!error) {
				resolve({ code: 0, stdout, stderr });
			} else if (typeof error.code === 'number') {
				resolve({ code: error.code, stdout, stderr });
			} else {
				reject(Object.assign(error, { stdout, stderr: String(stderr) }));
			}
		});
		child.stdin?.on('error', () => {});
		child.stdin?.end(input);
	});
}

/** Feeds the output to `onData` as text; `onData` returns false to stop it. */
function stream(cwd, args, onData, options = {}) {
	const { signal, timeout = 60_000 } = options;
	return new Promise((resolve, reject) => {
		const child = childProcess.spawn(executable(), [...HARDENED, ...args], { cwd, signal, timeout, env: environment(options), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
		let stopped = false;
		let errors = '';
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', text => {
			if (!stopped && onData(text) === false) {
				stopped = true;
				child.kill();
			}
		});
		child.stderr.on('data', chunk => {
			errors = (errors + chunk).slice(-4096);
		});
		child.on('error', reject);
		child.on('close', code => {
			if (code === 0 || stopped) {
				resolve({ cut: stopped });
			} else {
				reject(Object.assign(new Error(errors.trim() || 'git failed'), { code, stderr: errors }));
			}
		});
	});
}

/** The filters, merge drivers and hooks configured for `dir`, as `[scope, key, value]`. */
async function programs(dir, before, options) {
	const { code, stdout, stderr } = await execute(dir, [...before, 'config', '--show-scope', '-z', '--get-regexp', '^(filter\\..*\\.(clean|smudge|process|required)|merge\\..*\\.driver|hook\\..*)$'], options);
	if (code === 1) {
		return [];
	}
	if (code !== 0) {
		throw new Error(stderr.trim() || 'The Git configuration could not be read.');
	}
	const fields = stdout.split('\0');
	const found = [];
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const end = fields[i + 1].indexOf('\n');
		found.push([fields[i], end < 0 ? fields[i + 1] : fields[i + 1].slice(0, end), end < 0 ? 'true' : fields[i + 1].slice(end + 1)]);
	}
	return found;
}

/** The checked out submodules of the repository `dir` is in, whose own configuration git reads for their state. */
async function submodules(dir, options) {
	const { code, stdout } = await execute(dir, ['rev-parse', '--show-toplevel'], options);
	const top = stdout.replace(/\r?\n$/, '');
	if (code !== 0 || !top) {
		return { top: dir, inner: [] };
	}
	const inner = [];
	let rest = '';
	await stream(top, ['ls-files', '-s', '-z'], text => {
		const records = (rest + text).split('\0');
		rest = records.pop();
		for (const record of records) {
			if (record.startsWith('160000 ')) {
				const folder = path.join(top, record.slice(record.indexOf('\t') + 1));
				if (fs.existsSync(path.join(folder, '.git'))) {
					inner.push(folder);
				}
			}
		}
	}, options);
	return { top, inner };
}

/**
 * Options that switch off every program the repositories of `dirs` name. A filter or driver the person set up
 * globally keeps the global command (Git LFS), and a driver switched off reports a conflict, never a clean merge.
 */
async function withoutPrograms(dirs, { before = [], deep, ...options }) {
	const found = [];
	const queue = [...dirs];
	const seen = new Set();
	while (queue.length) {
		const dir = queue.pop();
		if (seen.size > MAX_REPOSITORIES) {
			throw new Error('The repository has too many submodules.');
		}
		if (deep) {
			const { top, inner } = await submodules(dir, options);
			if (seen.has(top)) {
				continue;
			}
			seen.add(top);
			queue.push(...inner);
		}
		found.push(...await programs(dir, before, options));
	}
	const own = new Map(found.filter(([scope]) => scope === 'global' || scope === 'system').map(([, key, value]) => [key, value]));
	const off = new Map();
	for (const [scope, key] of found) {
		const name = key.slice(0, key.lastIndexOf('.'));
		if (key.startsWith('hook.')) {
			off.set(`${name}.enabled`, 'false');
		} else if (scope !== 'global' && scope !== 'system') {
			off.set(key, own.get(key) ?? (key.startsWith('merge.') ? 'false' : ''));
			if (key.startsWith('filter.')) {
				off.set(`${name}.required`, own.get(`${name}.required`) ?? 'false');
			}
		}
	}
	return [...off].flatMap(([key, value]) => {
		// `-c` ends the key at the first "=".
		if (key.includes('=')) {
			throw new Error('The Git configuration has a name that cannot be switched off.');
		}
		return ['-c', `${key}=${value}`];
	});
}

/** `args` with what keeps this subcommand from running a program of the repository. */
async function hardened(cwd, args, options = {}) {
	const at = commandAt(args);
	const [command, ...rest] = args.slice(at);
	const before = args.slice(0, at);
	const safe = [command, ...(FLAGS[command] ?? []), ...rest];
	if (INERT.has(command) || (command === 'worktree' && rest[0] === 'list')) {
		return [...before, ...safe];
	}
	const target = command === 'worktree' && rest[0] === 'remove' ? rest.at(-1) : undefined;
	const deep = ['status', 'diff', 'worktree'].includes(command) && !rest.some(arg => /^--ignore-submodules(=all|=dirty)?$/.test(arg));
	const { signal, env, locks } = options;
	const off = await withoutPrograms([cwd, ...(target && fs.existsSync(target) ? [target] : [])], { before, deep, signal, env, locks });
	return [...before, ...off, ...safe];
}

/** The exit code and output of git; rejects only when git did not run to an end. */
async function run(cwd, args, options) {
	return execute(cwd, await hardened(cwd, args, options), options);
}

/** The output of a git command that has to succeed. */
async function git(cwd, args, options) {
	const { code, stdout, stderr } = await run(cwd, args, options);
	if (code !== 0) {
		throw Object.assign(new Error(String(stderr).trim() || `git ${args[commandAt(args)]} exited ${code}`), { code, stdout, stderr: String(stderr) });
	}
	return stdout;
}

/** The output, or undefined when git is missing, fails or takes too long. */
const attempt = (cwd, args, options) => git(cwd, args, options).catch(() => undefined);

/** Feeds the output to `write` as text. Resolves `{ cut: true }` when `maxBytes` stopped it. */
async function pipe(cwd, args, write, { maxBytes = 64 * 1024 * 1024, ...options } = {}) {
	let bytes = 0;
	return stream(cwd, await hardened(cwd, args, options), text => {
		bytes += Buffer.byteLength(text);
		write(text);
		return bytes <= maxBytes;
	}, options);
}

module.exports = { run, git, attempt, pipe, configure, findGit, findProgram };
