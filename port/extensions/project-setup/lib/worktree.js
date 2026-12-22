'use strict';
// A linked worktree starts without what Git ignores: find what the main worktree has and this one lacks, and copy the
// chosen files. Nothing is overwritten and no link is followed.
const fs = require('fs');
const path = require('path');
const { inside } = require('./files');

// Built or downloaded: each worktree makes its own.
const HEAVY = new Set(['.git', 'node_modules', '.venv', 'venv', 'target', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', 'Pods', 'vendor', 'DerivedData', '.build', '__pycache__', 'coverage', '.turbo', '.cache', 'tmp', 'temp', 'logs', 'log', '.gradle', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.yarn', '.pnpm-store', 'bin', 'obj', '.terraform', 'worktrees']);
const JUNK = /(?:\.(?:log|pyc|tsbuildinfo|swp|o|class|pid|tmp)|^\.DS_Store|^Thumbs\.db|^next-env\.d\.ts|^\.eslintcache)$/;
const MAX_SIZE = 10 * 1024 * 1024;
const MAX_FILES = 200;

// What a project cannot run without and what nobody can regenerate.
function localConfig(relative) {
	const name = path.posix.basename(relative);
	return /^\.env(?:\.|$)/.test(name) && !/\.(?:example|sample|template|dist)$/.test(name)
		|| /(?:^|\.)local(?:\.|$)/.test(name)
		|| /\.(?:pem|key|p12|jks|keystore|mobileprovision)$/.test(name)
		|| /^(?:secrets?|credentials)\b.*\.(?:json|ya?ml|toml|xcconfig)$/i.test(name)
		|| /^(?:local\.properties|\.npmrc|GoogleService-Info\.plist|google-services\.json|appsettings\.Development\.json|Secrets\.xcconfig)$/.test(name);
}

async function worktrees(root, git, signal) {
	const here = await git(root, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'], { signal });
	const [gitDir, commonDir, top] = here.stdout.split('\n');
	if (!here.ok || !top || gitDir === commonDir) {
		return undefined;
	}
	const list = await git(root, ['worktree', 'list', '--porcelain', '-z'], { signal });
	const first = list.stdout.split('\0\0')[0].split('\0');
	const main = first[0]?.startsWith('worktree ') ? first[0].slice(9) : undefined;
	return list.ok && main && !first.includes('bare') && main !== top ? { main, top } : undefined;
}

async function walk(main, directory, out) {
	const entries = await fs.promises.readdir(path.join(main, directory), { withFileTypes: true }).catch(() => []);
	// A large ignored folder is data or a build, not configuration.
	if (entries.length > 30) {
		return;
	}
	for (const entry of entries) {
		const child = `${directory}${entry.name}`;
		if (entry.isDirectory() && !HEAVY.has(entry.name) && child.split('/').length < 4) {
			await walk(main, `${child}/`, out);
		} else if (entry.isFile()) {
			out.push(child);
		}
	}
}

const exists = file => fs.promises.lstat(file).then(() => true, () => false);

// The ignored files of the main worktree this one lacks: { main, top, files: [{ path, size, recommended, tracked }] }.
async function missingFiles(root, git, signal) {
	const trees = await worktrees(root, git, signal);
	if (!trees) {
		return undefined;
	}
	const { main, top } = trees;
	const ignored = await git(main, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { signal });
	const candidates = [];
	for (const entry of ignored.stdout.split('\0').filter(Boolean)) {
		if (entry.split('/').some(segment => HEAVY.has(segment))) {
			continue;
		}
		if (entry.endsWith('/')) {
			await walk(main, entry, candidates);
		} else {
			candidates.push(entry);
		}
		if (candidates.length > 2000) {
			break;
		}
	}
	// Git lists an ignored file and also its folder when the pattern names the file.
	const unique = [...new Set(candidates)];
	const files = [];
	const ordered = unique.filter(file => !JUNK.test(path.posix.basename(file))).sort((a, b) => localConfig(b) - localConfig(a) || a.localeCompare(b));
	for (const file of ordered) {
		if (files.length >= MAX_FILES) {
			break;
		}
		const info = await fs.promises.lstat(path.join(main, file)).catch(() => undefined);
		if (info?.isFile() && info.size <= MAX_SIZE && !await exists(path.join(top, file))) {
			files.push({ path: file, size: info.size, recommended: localConfig(file) });
		}
	}
	if (files.length) {
		// A branch may ignore less than the main one: such a copy would show up as a change.
		const checked = await git(top, ['-c', 'core.quotePath=false', 'check-ignore', '--', ...files.map(file => file.path)], { signal });
		const here = new Set(checked.stdout.split('\n'));
		for (const file of files) {
			file.ignored = here.has(file.path);
		}
	}
	return { main, top, files };
}

// The deepest existing folder on the way to `directory` must still be inside `root`: no link leads the copy out.
async function makeInside(root, directory) {
	let existing = directory;
	while (!await exists(existing)) {
		existing = path.dirname(existing);
	}
	const [real, realRoot] = await Promise.all([fs.promises.realpath(existing), fs.promises.realpath(root)]);
	if (!inside(real, realRoot)) {
		throw new Error('the folder links outside the worktree');
	}
	await fs.promises.mkdir(directory, { recursive: true });
}

async function copyFiles({ main, top }, files) {
	const copied = [];
	const failed = [];
	for (const file of files) {
		try {
			const from = path.join(main, file);
			const to = path.join(top, file);
			const [info, real, realMain] = await Promise.all([fs.promises.lstat(from), fs.promises.realpath(from), fs.promises.realpath(main)]);
			if (!info.isFile() || !inside(real, realMain) || !inside(path.resolve(to), path.resolve(top))) {
				throw new Error('not a regular file of the main worktree');
			}
			await makeInside(top, path.dirname(to));
			await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
			copied.push(file);
		} catch (error) {
			failed.push({ file, reason: error.code === 'EEXIST' ? 'it already exists' : error.message });
		}
	}
	return { copied, failed };
}

async function worktreeFindings({ root, git, signal, trusted = true }) {
	// The folder itself says where its main worktree is.
	const result = trusted && await missingFiles(root, git, signal);
	const wanted = (result || undefined)?.files.filter(file => file.recommended) ?? [];
	if (!wanted.length) {
		return [];
	}
	return [{
		id: `worktree:${wanted.map(file => file.path).join(',')}`, rank: 20, severity: 'error',
		title: `${wanted.length} ${wanted.length === 1 ? 'file' : 'files'} missing from main`,
		detail: `ignored files of the main worktree: ${wanted.slice(0, 4).map(file => file.path).join(', ')}`,
		items: wanted.slice(0, 50).map(file => ({ label: file.path, description: 'in the main worktree' })),
		action: { kind: 'copy' },
	}];
}

module.exports = { missingFiles, copyFiles, worktreeFindings, localConfig };
