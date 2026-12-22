'use strict';
// What would conflict if the worktrees' branches were merged now. Every merge runs in a private bare repository that
// borrows the objects of the real one: no configuration of the repository, and so none of its merge drivers, filters or
// text conversions, applies, and nothing is written into it.
const fs = require('fs');
const path = require('path');
const { git, run } = require('../../agent-workspace/lib/git');

const BRANCHES = 12;
const FILES = 2000;
const FILE_BYTES = 5 * 1024 * 1024;
const MERGED_BYTES = 2 * 1024 * 1024;
// Without them the checked-out files would be stored unlike the committed ones.
const COPIED = ['core.autocrlf', 'core.eol', 'core.filemode', 'core.symlinks', 'core.precomposeunicode'];
const PRISTINE = {
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_ATTR_NOSYSTEM: '1',
	GIT_AUTHOR_NAME: 'Worktrees',
	GIT_AUTHOR_EMAIL: 'worktrees@localhost',
	GIT_AUTHOR_DATE: '1000000000 +0000',
	GIT_COMMITTER_NAME: 'Worktrees',
	GIT_COMMITTER_EMAIL: 'worktrees@localhost',
	GIT_COMMITTER_DATE: '1000000000 +0000',
};

const PREFIX = 'worktree-conflicts-';

function ended(pid) {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return error.code === 'ESRCH';
	}
}

/**
 * A killed window disposes nothing: the folders of processes that ended go with the next first comparison. Best
 * effort, and only real folders of this user.
 */
async function sweep(storage) {
	for (const name of await fs.promises.readdir(storage).catch(() => [])) {
		const pid = name.startsWith(PREFIX) ? Number(name.slice(PREFIX.length).split('-')[0]) : 0;
		if (pid > 0 && ended(pid)) {
			const dir = path.join(storage, name);
			try {
				const stat = await fs.promises.lstat(dir);
				if (stat.isDirectory() && stat.uid === (process.getuid?.() ?? stat.uid)) {
					await fs.promises.rm(dir, { recursive: true, force: true });
				}
			} catch {
				// It stays for another time.
			}
		}
	}
}

const split = text => text.split('\0').filter(Boolean);
const label = item => item.branch ?? `detached-${item.head.slice(0, 7)}`;

/** Whether the worktree holds work the default branch does not have. */
const takesPart = item => !item.missing && !item.error && !/^0*$/.test(item.head ?? '') && (item.changed > 0 || (!item.merged && item.ahead !== 0));

/** `storage` is a folder of this extension, where the private repositories live. */
function createConflicts({ storage }) {
	const repos = new Map();
	let top;

	async function open(repo, options) {
		let scratch = repos.get(repo.commonDir);
		if (scratch) {
			return scratch;
		}
		if (!top) {
			// The snapshots hold uncommitted work: for this user only.
			await fs.promises.mkdir(storage, { recursive: true, mode: 0o700 });
			await fs.promises.chmod(storage, 0o700);
			await sweep(storage);
			top = await fs.promises.mkdtemp(path.join(storage, `${PREFIX}${process.pid}-`));
		}
		const dir = await fs.promises.mkdtemp(path.join(top, 'repo-'));
		const format = (await git(repo.root, ['rev-parse', '--show-object-format'], options)).trim();
		await git(top, ['init', '-q', '--bare', '--template=', `--object-format=${format}`, dir], { ...options, env: PRISTINE });
		await fs.promises.mkdir(path.join(dir, 'objects', 'info'), { recursive: true });
		await fs.promises.writeFile(path.join(dir, 'objects', 'info', 'alternates'), `${path.join(repo.commonDir, 'objects')}\n`);
		await fs.promises.copyFile(path.join(repo.commonDir, 'shallow'), path.join(dir, 'shallow')).catch(() => {});
		const settings = ['-c', 'core.attributesFile=/dev/null'];
		for (const key of COPIED) {
			const value = await run(repo.root, ['config', '--get', key], options);
			if (value.code === 0) {
				settings.push('-c', `${key}=${value.stdout.trim()}`);
			}
		}
		scratch = { dir, settings, snapshots: new Map(), merges: new Map(), changes: new Map(), indexes: 0 };
		repos.set(repo.commonDir, scratch);
		return scratch;
	}

	const inScratch = (scratch, args, options, more = []) => [[...scratch.settings, `--git-dir=${scratch.dir}`, ...more, ...args], { ...options, env: { ...PRISTINE, ...options?.env } }];
	const own = (scratch, args, options) => git(scratch.dir, ...inScratch(scratch, args, options));

	/** A commit of the worktree as it is now, made through a temporary index; its head when nothing changed. */
	async function snapshot(scratch, item, options) {
		if (!item.changed) {
			return { oid: item.head };
		}
		const status = split(await git(item.path, ['status', '--porcelain=v2', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=all'], options));
		if (status.some(entry => entry.startsWith('u ')) || status.length > FILES) {
			return { oid: item.head, commitsOnly: true };
		}
		const files = [];
		const state = [item.head];
		let skipped = false;
		for (const entry of status) {
			const file = entry[0] === '?' ? entry.slice(2) : entry.split(' ').slice(8).join(' ');
			const stat = await fs.promises.lstat(path.join(item.path, file)).catch(() => undefined);
			// Directories are nested repositories and submodules.
			if (!stat || stat.isSymbolicLink() || (stat.isFile() && stat.size <= FILE_BYTES)) {
				files.push(file);
				state.push(`${file}\0${stat?.mtimeMs}\0${stat?.size}\0${stat?.mode}`);
			} else {
				skipped = true;
			}
		}
		const key = state.join('\0');
		const known = scratch.snapshots.get(item.path);
		if (known?.key === key) {
			return known.value;
		}
		const index = path.join(scratch.dir, `snapshot-${scratch.indexes++}`);
		const indexed = { ...options, env: { GIT_INDEX_FILE: index } };
		const inTree = (args, more) => git(item.path, ...inScratch(scratch, args, { ...indexed, ...more }, [`--work-tree=${item.path}`]));
		try {
			await inTree(['read-tree', item.head]);
			await inTree(['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], { input: files.map(file => `${file}\0`).join('') });
			const tree = (await inTree(['write-tree'])).trim();
			const oid = (await own(scratch, ['commit-tree', tree, '-p', item.head, '-m', 'snapshot'], options)).trim();
			const value = { oid, uncommitted: true, commitsOnly: skipped };
			scratch.snapshots.set(item.path, { key, value });
			return value;
		} catch (error) {
			if (options.signal?.aborted) {
				throw error;
			}
			return { oid: item.head, commitsOnly: true };
		} finally {
			await fs.promises.rm(index, { force: true });
		}
	}

	/** Names a side so the conflict markers say which branch each part is from. */
	async function name(scratch, side, options) {
		const ref = `refs/heads/${side.label}`;
		side.ref = (await run(scratch.dir, ...inScratch(scratch, ['update-ref', ref, side.oid], options))).code === 0 ? side.label : side.oid;
		return side;
	}

	async function merge(scratch, a, b, options) {
		const key = `${a.ref} ${a.oid} ${b.ref} ${b.oid}`;
		let result = scratch.merges.get(key);
		if (!result) {
			const { code, stdout, stderr } = await run(scratch.dir, ...inScratch(scratch, ['merge-tree', '--write-tree', '-z', '--name-only', a.ref, b.ref], options));
			// Older Git answers --write-tree with its usage; unrelated histories are not a conflict to list.
			if (code > 1) {
				if (/unrelated histories/.test(stderr)) {
					return { files: [] };
				}
				throw new Error(code === 129 ? 'Conflicts Ahead needs Git 2.38 or newer.' : stderr.trim() || `git merge-tree exited ${code}`);
			}
			const fields = stdout.split('\0');
			result = { tree: fields[0], files: code ? fields.slice(1, fields.indexOf('', 1)) : [] };
			scratch.merges.set(key, result);
		}
		return result;
	}

	async function changed(scratch, base, side, options) {
		const key = `${base.oid} ${side.oid}`;
		let files = scratch.changes.get(key);
		if (!files) {
			files = new Set(split(await own(scratch, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '--no-renames', '-z', `${base.oid}...${side.oid}`, '--'], options)));
			scratch.changes.set(key, files);
		}
		return files;
	}

	/** The default branch to merge into: the local one when it is ahead of the remote one. */
	async function target(repo, items, options) {
		const bases = items.find(item => item.base)?.base;
		if (!bases) {
			return undefined;
		}
		const local = items[0].defaultBranch;
		const ahead = local && (await run(repo.root, ['merge-base', '--is-ancestor', bases.ref, `refs/heads/${local}`], options)).code === 0;
		const ref = ahead ? `refs/heads/${local}` : bases.ref;
		return { label: ahead ? local : bases.label, oid: (await git(repo.root, ['rev-parse', `${ref}^{commit}`], options)).trim() };
	}

	/**
	 * The conflicts among the worktrees of one repository and with its default branch, and the files two branches
	 * both edit without one.
	 */
	async function analyze(repo, items, { signal } = {}) {
		const options = { signal };
		const candidates = items.filter(takesPart).sort((a, b) => b.activity - a.activity);
		const result = { repo, sides: [], conflicts: [], same: [], skipped: Math.max(0, candidates.length - BRANCHES), base: undefined };
		if (!candidates.length) {
			return result;
		}
		const scratch = await open(repo, options);
		const base = await target(repo, items, options);
		result.base = base && await name(scratch, base, options);
		for (const item of candidates.slice(0, BRANCHES)) {
			signal?.throwIfAborted();
			const side = { ...(await snapshot(scratch, item, options)), path: item.path, label: label(item), onDefault: item.branch === item.defaultBranch };
			if (side.onDefault) {
				side.label = `${side.label}-worktree`;
			}
			result.sides.push(await name(scratch, side, options));
		}
		const compare = async (a, b) => {
			signal?.throwIfAborted();
			const { tree, files } = await merge(scratch, a, b, options);
			if (files.length) {
				result.conflicts.push({ a, b, tree, files, dir: scratch.dir });
			}
			return files;
		};
		for (const [i, a] of result.sides.entries()) {
			if (base && !a.onDefault) {
				await compare(a, base);
			}
			for (const b of result.sides.slice(i + 1)) {
				const conflicting = new Set(await compare(a, b));
				if (base) {
					const theirs = await changed(scratch, base, b, options);
					const files = [...await changed(scratch, base, a, options)].filter(file => theirs.has(file) && !conflicting.has(file));
					if (files.length) {
						result.same.push({ a, b, files });
					}
				}
			}
		}
		return result;
	}

	/** The merged text of a conflicting file, with its markers. */
	async function merged(conflict, file, options) {
		const scratch = [...repos.values()].find(one => one.dir === conflict.dir);
		if (!scratch) {
			return 'This comparison is gone. Show the conflicts again.';
		}
		const note = 'No conflict markers: one side deleted or renamed the file, or it is binary.';
		try {
			const text = await own(scratch, ['cat-file', 'blob', `${conflict.tree}:${file}`], { ...options, maxBuffer: MERGED_BYTES });
			if (text.includes('\0')) {
				return note;
			}
			return /^<{7} /m.test(text) ? text : `${note}\n\n${text}`;
		} catch (error) {
			return error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'The file is too large to show.' : note;
		}
	}

	/**
	 * Merges the branches one by one in the private repository, each time taking the one that conflicts least with what
	 * is merged so far and then with the branches still waiting.
	 */
	async function order(analysis, { signal } = {}) {
		const options = { signal };
		const scratch = await open(analysis.repo, options);
		const steps = [];
		let waiting = analysis.sides.filter(side => !side.onDefault);
		let merged = analysis.base;
		if (!merged) {
			return steps;
		}
		while (waiting.length) {
			const tried = [];
			for (const side of waiting) {
				const later = analysis.conflicts.filter(one => (one.a === side && waiting.includes(one.b)) || (one.b === side && waiting.includes(one.a))).length;
				tried.push({ side, later, ...await merge(scratch, merged, side, options) });
			}
			tried.sort((a, b) => a.files.length - b.files.length || a.later - b.later || a.side.label.localeCompare(b.side.label));
			const best = tried[0];
			steps.push({ side: best.side, files: best.files, later: best.later });
			waiting = waiting.filter(side => side !== best.side);
			if (best.tree) {
				// A conflicting step goes on with the markers in, as if it were resolved.
				const oid = (await own(scratch, ['commit-tree', best.tree, '-p', merged.oid, '-p', best.side.oid, '-m', 'merged'], options)).trim();
				merged = await name(scratch, { label: 'merged-so-far', oid }, options);
			}
		}
		return steps;
	}

	async function dispose() {
		repos.clear();
		if (top) {
			const dir = top;
			top = undefined;
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	}

	return { analyze, merged, order, dispose };
}

module.exports = { createConflicts, takesPart, BRANCHES };
