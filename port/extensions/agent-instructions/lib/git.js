'use strict';
const git = require('../../agent-workspace/lib/git');

// A failure answers with what was printed: check-ignore exits 1 when nothing is ignored.
const run = (root, args, input) => git.run(root, args, { input, timeout: 5000, maxBuffer: 4 * 1024 * 1024 }).then(result => result.stdout, () => '');

// Old path to new path, from the last commits. No --diff-filter: with one, -n counts only commits that have a rename,
// and git walks the whole history looking for them.
async function renames(root) {
	const out = await run(root, ['log', '-M', '--name-status', '--format=', '--relative', '-z', '-n', '1000']);
	const fields = out.split('\0').map(field => field.trim());
	const found = new Map();
	for (let i = 0; i < fields.length;) {
		const status = fields[i++];
		if (!/^[A-Z]\d*$/.test(status)) {
			continue;
		}
		if (status[0] === 'R' || status[0] === 'C') {
			const [from, to] = [fields[i++], fields[i++]];
			if (status[0] === 'R' && !found.has(from)) {
				found.set(from, to);
			}
		} else {
			i++;
		}
	}
	return found;
}

async function ignored(root, paths) {
	// The trailing slash makes a `dir/` pattern match a folder that does not exist yet.
	const out = await run(root, ['check-ignore', '-z', '--stdin'], paths.flatMap(path => [path, `${path}/`]).join('\0'));
	return new Set(out.split('\0').filter(Boolean).map(path => path.replace(/\/$/, '')));
}

module.exports = { renames, ignored };
