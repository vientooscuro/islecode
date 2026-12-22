'use strict';
const { execFile } = require('child_process');

// Repository config can name programs for git to run; these commands need none of them.
const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];

const run = (root, args, input) => new Promise(resolve => {
	const child = execFile('git', [...SAFE, ...args], { cwd: root, timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => resolve(stdout ?? ''));
	child.stdin?.on('error', () => {});
	child.stdin?.end(input);
});

// Old path to new path, from the last commits. No --diff-filter: with one, -n counts only commits that have a rename,
// and git walks the whole history looking for them.
async function renames(root) {
	const out = await run(root, ['log', '-M', '--name-status', '--format=', '--no-ext-diff', '--relative', '-z', '-n', '1000']);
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
