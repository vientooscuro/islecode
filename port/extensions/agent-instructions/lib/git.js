'use strict';
const { execFile } = require('child_process');

// A repository's config can name programs for git to run. Everything that reaches one from `log` or `check-ignore`
// is switched off here; -c wins over the repository's config and what it includes.
const SAFE = [
	'--no-pager',
	...[
		'core.fsmonitor=false', 'core.hooksPath=/dev/null', 'core.pager=cat', 'core.sshCommand=false', 'core.askPass=false', 'credential.helper=',
		'log.showSignature=false', 'gpg.program=false', 'gpg.ssh.program=false', 'gpg.x509.program=false', 'protocol.allow=never', 'safe.bareRepository=explicit',
	].flatMap(setting => ['-c', setting]),
];

// An empty GIT_ALLOW_PROTOCOL outranks any protocol.<name>.allow of the repository, so no transport starts.
const env = () => ({ ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });

const run = (root, args, input) => new Promise(resolve => {
	const child = execFile('git', [...SAFE, ...args], { cwd: root, env: env(), timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => resolve(stdout ?? ''));
	child.stdin?.on('error', () => {});
	child.stdin?.end(input);
});

// Old path to new path, from the last commits. No --diff-filter: with one, -n counts only commits that have a rename,
// and git walks the whole history looking for them.
async function renames(root) {
	const out = await run(root, ['log', '-M', '--name-status', '--format=', '--no-ext-diff', '--no-textconv', '--no-show-signature', '--relative', '-z', '-n', '1000']);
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
