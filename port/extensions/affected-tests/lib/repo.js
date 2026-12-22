'use strict';
// The repository as the selection sees it: git without a shell, bounded file reads and the fingerprint of a change.
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const hardened = require('../../agent-workspace/lib/git');

const MAX_READ = 512 * 1024;
const MAX_CHANGED = 3000;
// What a test run itself leaves behind; it must not make its own result outdated.
const RUN_LEFTOVERS = /(^|\/)(__pycache__|\.pytest_cache|node_modules|target|\.build|\.gradle|coverage|\.nx|\.turbo)\/|\.pyc$|(^|\/)\.coverage$/;

/** A program run without a shell, with a timeout and bounded output. */
function exec(command, args, { cwd, env, signal, timeout = 60_000 } = {}) {
	return new Promise((resolve, reject) => {
		const program = path.isAbsolute(command) ? command : hardened.findProgram(process.platform === 'win32' ? `${command}.exe` : command, env?.PATH);
		if (!program) {
			throw new Error(`${command} was not found.`);
		}
		childProcess.execFile(program, args, { cwd, env: { ...process.env, ...env }, signal, timeout, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) {
				error.stderr = String(stderr);
				reject(error);
			} else {
				resolve(String(stdout));
			}
		});
	});
}

const git = (cwd, args, signal) => hardened.git(cwd, args, { signal, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
const quiet = promise => promise.then(out => out.trim(), () => '');
const zList = out => out.split('\0').filter(Boolean);

/** A regular file inside the root, read up to the cap; anything else is null. A link is never followed out. */
function reader(root) {
	const real = fs.realpathSync(root);
	const cache = new Map();
	return file => {
		if (!cache.has(file)) {
			let text = null;
			try {
				const full = fs.realpathSync(path.join(root, file));
				const stat = fs.statSync(full);
				if (full.startsWith(real + path.sep) && stat.isFile() && stat.size <= MAX_READ) {
					text = fs.readFileSync(full, 'utf8');
				}
			} catch {
				// Gone or unreadable.
			}
			cache.set(file, text);
		}
		return cache.get(file);
	};
}

async function repository(folder, signal) {
	return (await git(folder, ['rev-parse', '--show-toplevel'], signal)).replace(/\n$/, '');
}

/** HEAD, or for the branch the merge base with the default branch. */
async function baseOf(root, branch, signal) {
	const head = await quiet(git(root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'], signal));
	if (!head) {
		throw new Error('The repository has no commit yet.');
	}
	if (!branch) {
		return { head, base: head, label: 'uncommitted changes' };
	}
	const remote = await quiet(git(root, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], signal));
	for (const name of [remote, 'origin/main', 'origin/master', 'main', 'master']) {
		const base = name && !name.startsWith('-') && (await quiet(git(root, ['merge-base', 'HEAD', name], signal)));
		if (base) {
			return { head, base, label: `the branch against ${name}` };
		}
	}
	throw new Error('No default branch was found to compare with.');
}

/** Every file that differs from `base`, untracked ones included. A rename is a deletion and an addition. */
async function changedFiles(root, base, signal) {
	const fields = zList(await git(root, ['diff', '--name-status', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', base, '--'], signal));
	const changed = new Map();
	for (let i = 0; i + 1 < fields.length; i += 2) {
		changed.set(fields[i + 1], { path: fields[i + 1], deleted: fields[i] === 'D' });
	}
	for (const file of zList(await git(root, ['ls-files', '-z', '--others', '--exclude-standard'], signal))) {
		if (!RUN_LEFTOVERS.test(file)) {
			changed.set(file, { path: file, deleted: false });
		}
	}
	return [...changed.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** HEAD, whether anything but a run's own leftovers is uncommitted, and the fingerprint against `base`. */
async function snapshot(root, base, signal) {
	const head = await quiet(git(root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'], signal));
	const status = zList(await git(root, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'], signal));
	const dirty = status.some(entry => !(entry.startsWith('?? ') && RUN_LEFTOVERS.test(entry.slice(3))));
	return { head, dirty, fingerprint: await fingerprint(root, base, signal) };
}

const listFiles = async (root, signal) => new Set(zList(await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], signal)));

function hashFile(full) {
	return new Promise(resolve => {
		const hash = crypto.createHash('sha256');
		fs.createReadStream(full).on('data', chunk => hash.update(chunk)).on('end', () => resolve(hash.digest('hex'))).on('error', () => resolve('unreadable'));
	});
}

/**
 * One digest of everything that differs from `base`. Committing the same content keeps it; any edit changes it.
 * git hash-object is not used: it would run the clean filters the repository configures.
 */
async function fingerprint(root, base, signal) {
	const changed = await changedFiles(root, base, signal);
	if (changed.length > MAX_CHANGED) {
		throw new Error(`More than ${MAX_CHANGED} files differ; no state is recorded for so large a change.`);
	}
	const digest = crypto.createHash('sha256').update(base);
	for (const { path: file } of changed) {
		signal?.throwIfAborted();
		const full = path.join(root, file);
		const stat = fs.lstatSync(full, { throwIfNoEntry: false });
		let value = 'gone';
		if (stat?.isSymbolicLink()) {
			value = `link ${fs.readlinkSync(full)}`;
		} else if (stat?.isFile()) {
			value = `${stat.mode & 0o111 ? 'x' : '-'} ${await hashFile(full)}`;
		} else if (stat?.isDirectory()) {
			// A submodule: its commit and its own changes are what can be told.
			value = await quiet(git(full, ['rev-parse', 'HEAD'], signal)) + await quiet(git(full, ['status', '--porcelain', '-z'], signal));
		}
		digest.update(`\0${file}\0${value}`);
	}
	return digest.digest('hex');
}

module.exports = { exec, git, reader, repository, baseOf, changedFiles, listFiles, fingerprint, snapshot };
