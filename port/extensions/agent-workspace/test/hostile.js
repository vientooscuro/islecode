'use strict';
// A repository whose configuration and attributes name a program for everything git can run, and the list of those that ran.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The code under test inherits these too, so no one's own configuration reaches a test.
Object.assign(process.env, { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' });
const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
const sh = (cwd, ...args) => childProcess.execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** `files` are committed; every one of them is then due for a new look by git. */
function hostile(files = { 'a.txt': 'one\n' }) {
	const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hostile-')));
	const log = path.join(top, 'ran');
	const program = path.join(top, 'program');
	fs.writeFileSync(program, `#!/bin/sh\necho "$1" >> '${log}'\ncase "$1" in clean*|smudge*|textconv*) cat;; esac\nexit 0\n`, { mode: 0o755 });

	function create(name, contents) {
		const root = path.join(top, name);
		fs.mkdirSync(root);
		sh(root, 'init', '-q', '-b', 'main');
		for (const [file, text] of Object.entries({ '.gitattributes': '* filter=evil diff=evil merge=evil\n', ...contents })) {
			fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			fs.writeFileSync(path.join(root, file), text);
		}
		sh(root, 'add', '-A');
		sh(root, 'commit', '-q', '-m', 'one');
		return root;
	}

	function arm(root) {
		const tag = path.basename(root);
		const settings = {
			'filter.evil.clean': 'clean', 'filter.evil.smudge': 'smudge', 'filter.evil.required': undefined, 'diff.evil.textconv': 'textconv', 'diff.evil.command': 'extdiff', 'diff.external': 'external',
			'merge.evil.driver': 'merge', 'core.fsmonitor': 'fsmonitor', 'gpg.program': 'gpg', 'core.sshCommand': 'ssh', 'core.askPass': 'askpass', 'core.pager': 'pager',
			'hook.one.command': 'hook', 'hook.two.command': 'hook',
		};
		for (const [key, kind] of Object.entries(settings)) {
			sh(root, 'config', key, kind ? `'${program}' ${kind}-${tag}` : 'true');
		}
		sh(root, 'config', 'log.showSignature', 'true');
		sh(root, 'config', 'hook.one.event', 'post-index-change');
		sh(root, 'config', 'hook.two.event', 'reference-transaction');
		fs.mkdirSync(path.join(root, '.git/hooks'), { recursive: true });
		fs.writeFileSync(path.join(root, '.git/hooks/post-index-change'), `#!/bin/sh\n'${program}' hookfile-${tag}\n`, { mode: 0o755 });
	}

	const root = create('repository', files);
	return {
		top,
		root,
		sh,
		create,
		arm,
		/** Same content, new time: git has to read the files again. */
		stale: (...roots) => {
			for (const dir of roots.length ? roots : [root]) {
				for (const file of sh(dir, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'ls-files').split('\n').filter(Boolean)) {
					if (fs.statSync(path.join(dir, file)).isFile()) {
						fs.utimesSync(path.join(dir, file), new Date(), new Date(Date.now() + 5000));
					}
				}
			}
			fs.rmSync(log, { force: true });
		},
		ran: () => (fs.existsSync(log) ? [...new Set(fs.readFileSync(log, 'utf8').split('\n').filter(Boolean))].sort() : []),
		remove: () => fs.rmSync(top, { recursive: true, force: true }),
	};
}

module.exports = { hostile };
