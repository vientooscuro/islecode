'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { scan, remote } = require('../lib/scan');
const { findGit, SAFE, ENV } = require('../lib/git');
const { group, age } = require('../lib/status');
const { excluder } = require('../lib/glob');

const DAY = 86400_000;

test('grouping', () => {
	const now = 100 * DAY;
	const at = (done, days, status) => group({ done, total: 3, status }, now - days * DAY, now);
	assert.deepStrictEqual([at(1, 5), at(0, 1), at(0, 5), at(3, 90), at(1, 31), at(0, 5, 'done'), at(1, 1, 'abandoned'), at(0, 5, 'in-progress')], ['progress', 'progress', 'notStarted', 'done', 'stale', 'done', 'stale', 'progress']);
	assert.deepStrictEqual([age(now - 120_000, now), age(now - 3 * 3600_000, now), age(now - 9 * DAY, now)], ['2m', '3h', '9d']);
});

test('files.exclude patterns', () => {
	const excluded = excluder({ '**/out': true, 'docs/{old,tmp}/**': true, '*.bak.md': true, 'kept/**': false });
	assert.deepStrictEqual(['out/a.md', 'x/out/a.md', 'docs/old/a.md', 'docs/new/a.md', 'a.bak.md', 'kept/a.md'].map(excluded), [true, true, true, false, true, false]);
});

function repository() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plans-'));
	const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
	const write = (file, text) => {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), text);
	};
	const commit = message => {
		git('add', '-A');
		git('commit', '-qm', message);
	};
	git('init', '-qb', 'main');
	return { root, git, write, commit };
}

test('evidence, existing names, ignored files and other worktrees', async () => {
	const { root, git, write, commit } = repository();
	write('.gitignore', 'ignored/\n');
	write('src/old.js', '1');
	write('docs/plans/a.md', '# A\n- [ ] add `src/new.js` and `src/old.js`\n- [ ] change `src/old.js`\n- [ ] add `src/never.js`\n');
	write('ignored/b.md', '- [ ] b\n');
	write('notes.md', 'no tasks\n');
	commit('plan');
	write('src/new.js', '2');
	commit('add new');
	const other = `${root}-wt`;
	git('worktree', 'add', '-q', '-b', 'agent/login', other);
	fs.writeFileSync(path.join(other, 'docs/plans/a.md'), '# A\n- [x] add `src/new.js` and `src/old.js`\n- [ ] change `src/old.js`\n- [ ] add `src/never.js`\n');
	try {
		const { plans } = await scan(root, { trusted: true });
		assert.deepStrictEqual(plans.map(plan => plan.rel), ['docs/plans/a.md']);
		assert.strictEqual((await scan(root)).plans[0].elsewhere, undefined);
		const [plan] = plans;
		// old.js was not touched after the plan, so neither task naming it counts.
		assert.deepStrictEqual(plan.tasks.map(task => task.evidence?.length), [undefined, undefined, undefined]);
		assert.deepStrictEqual(plan.tasks.map(task => task.shown.files), [['src/new.js', 'src/old.js'], ['src/old.js'], []]);
		assert.deepStrictEqual(plan.elsewhere, { done: 1, total: 3, branch: 'agent/login' });
		assert.strictEqual(plan.group, 'progress');
		write('src/old.js', '3');
		commit('change old');
		const again = (await scan(root)).plans[0];
		// A listed folder whose .git belongs to another repository is not read.
		const foreign = repository();
		fs.writeFileSync(path.join(other, '.git'), `gitdir: ${path.join(foreign.root, '.git')}\n`);
		assert.strictEqual((await scan(root, { trusted: true })).plans[0].elsewhere, undefined);
		fs.rmSync(foreign.root, { recursive: true, force: true });
		assert.deepStrictEqual(again.tasks.map(task => task.evidence?.map(entry => entry.subject)), [['add new', 'change old'], ['change old'], undefined]);
		// Nothing is ticked for the person.
		assert.strictEqual(again.done, 0);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(other, { recursive: true, force: true });
	}
});

test('a committed plan is as old as its commit, unsaved text wins, links out are not read', async () => {
	const { root, write, commit } = repository();
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'plans-out-'));
	try {
		write('TODO.md', '- [ ] a\n');
		fs.writeFileSync(path.join(outside, 'secret.md'), '- [ ] secret\n');
		fs.symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'link.md'));
		commit('plan');
		const later = Date.now() + 40 * DAY;
		fs.utimesSync(path.join(root, 'TODO.md'), new Date(later), new Date(later));
		const { plans } = await scan(root, { now: later });
		assert.deepStrictEqual(plans.map(plan => [plan.rel, plan.group]), [['TODO.md', 'stale']]);
		const unsaved = await scan(root, { now: later, overlay: () => '- [x] a\n' });
		assert.deepStrictEqual(unsaved.plans.map(plan => plan.group), ['done']);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
});

test('git is an absolute path, cannot reach a remote and remote worktree paths are refused', () => {
	assert.strictEqual(findGit('git', '.:bin'), undefined);
	assert.ok(path.isAbsolute(findGit(undefined)));
	for (const flag of ['protocol.allow=never', 'core.sshCommand=false', 'credential.helper=', 'core.askPass=false']) {
		assert.ok(SAFE.includes(flag), flag);
	}
	assert.deepStrictEqual([ENV.GIT_ALLOW_PROTOCOL, ENV.NoDefaultCurrentDirectoryInExePath], ['', '1']);
	assert.deepStrictEqual(['//host/share', '\\\\?\\C:\\x', '/dev/fd', 'relative', '/tmp/tree'].map(remote), [true, true, true, true, false]);
});
