'use strict';
// Whether a commit's work is already in the default branch: by ancestry, by the patch ids of its commits (rebase,
// cherry-pick), by a merge that would change nothing, or by one commit of the branch with the same patch (squash).
const { git, run } = require('../../agent-workspace/lib/git');

async function exists(root, ref, options) {
	return (await run(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], options)).code === 0;
}

/** The default branch as local and remote refs, the remote one first. */
async function defaultBranch(root, options) {
	const names = [];
	const remotes = (await git(root, ['remote'], options)).split('\n').filter(Boolean);
	remotes.sort((a, b) => Number(b === 'origin') - Number(a === 'origin'));
	const bases = [];
	for (const remote of remotes) {
		const head = await run(root, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`], options);
		const prefix = `refs/remotes/${remote}/`;
		if (head.code === 0 && await exists(root, head.stdout.trim(), options)) {
			const name = head.stdout.trim().slice(prefix.length);
			bases.push({ ref: head.stdout.trim(), label: `${remote}/${name}` });
			names.push(name);
			break;
		}
	}
	for (const name of names.length ? names : ['main', 'master', 'trunk']) {
		for (const remote of bases.length ? [] : remotes) {
			if (await exists(root, `refs/remotes/${remote}/${name}`, options)) {
				bases.push({ ref: `refs/remotes/${remote}/${name}`, label: `${remote}/${name}` });
				break;
			}
		}
		if (await exists(root, `refs/heads/${name}`, options)) {
			bases.push({ ref: `refs/heads/${name}`, label: name });
			return { name, bases };
		}
		if (bases.length) {
			return { name, bases };
		}
	}
	return { name: undefined, bases };
}

async function patchIds(root, diff, options) {
	const text = await git(root, ['patch-id', '--verbatim'], { ...options, input: diff });
	return text.split('\n').filter(Boolean).map(line => line.split(' ')[0]);
}

async function containedIn(root, head, base, options) {
	if ((await run(root, ['merge-base', '--is-ancestor', head, base], options)).code === 0) {
		return 'ancestor';
	}
	// git cherry skips merge commits, so it cannot vouch for a branch that has one.
	if (!Number(await git(root, ['rev-list', '--count', '--merges', `${base}..${head}`], options))) {
		const picked = (await git(root, ['cherry', base, head], options)).split('\n').filter(Boolean);
		if (picked.length && picked.every(line => line.startsWith('-'))) {
			return 'patch-id';
		}
	}
	const merge = await run(root, ['merge-tree', '--write-tree', base, head], options);
	if (merge.code === 0 && merge.stdout.split('\n')[0] === (await git(root, ['rev-parse', `${base}^{tree}`], options)).trim()) {
		return 'empty-merge';
	}
	const fork = await run(root, ['merge-base', base, head], options);
	if (fork.code !== 0) {
		return undefined;
	}
	const from = fork.stdout.trim();
	const plain = ['--no-ext-diff', '--no-textconv', '--no-color'];
	const diff = await git(root, ['diff', ...plain, from, head], options);
	// A patch id does not cover a binary file's content.
	if (!diff || /^Binary files /m.test(diff)) {
		return undefined;
	}
	const [wanted] = await patchIds(root, diff, options);
	const log = await git(root, ['log', '-p', '--no-show-signature', '--no-merges', '-n', '500', '--format=commit %H', ...plain, `${from}..${base}`], options);
	return wanted && (await patchIds(root, log, options)).includes(wanted) ? 'squash' : undefined;
}

/** How and where `head` is contained in the default branch, or undefined; a failed check counts as not contained. */
async function mergedInto(root, head, bases, options) {
	for (const base of bases) {
		try {
			const how = await containedIn(root, head, base.ref, options);
			if (how) {
				return { how, base: base.label };
			}
		} catch (error) {
			if (options?.signal?.aborted) {
				throw error;
			}
		}
	}
	return undefined;
}

module.exports = { defaultBranch, mergedInto };
