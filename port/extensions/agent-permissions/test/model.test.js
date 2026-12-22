'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { scan } = require('../lib/scan');
const { fixture } = require('./fixture');
const { tree, report } = require('../lib/tree');

async function model(t, files, options = {}) {
	const made = fixture(files);
	t.after(made.remove);
	if (options.git) {
		const git = (...args) => execFileSync('git', args, { cwd: made.root, stdio: 'ignore' });
		git('init', '-q');
		git('add', '-f', ...options.git);
		if (options.hooksPath) {
			git('config', 'core.hooksPath', options.hooksPath);
		}
	}
	return { ...(await scan(made.root, made.env)), made };
}

const allows = found => found.claude.runs.filter(row => row.list === 'allow').map(row => row.rule);
const ids = found => found.findings.map(finding => finding.id);

test('allow rules merge across scopes, deny beats ask beats allow wherever they come from', async t => {
	const found = await model(t, {
		'~/.claude/settings.json': { permissions: { allow: ['Bash(npm run *)', 'Bash(git push *)', 'Bash(make)'], deny: ['Bash(rm *)'] } },
		'.claude/settings.json': { permissions: { allow: ['Bash(rm -rf build)', 'Bash(npm run *)', 'Bash(docker ps *)'], deny: ['Bash(git push *)'] } },
		'.claude/settings.local.json': { permissions: { ask: ['Bash(make)'], allow: ['Edit(**)'] } },
	});
	assert.deepStrictEqual(allows(found).sort(), ['Bash(docker ps *)', 'Bash(npm run *)', 'Edit(**)']);
	const npm = found.claude.runs.find(row => row.rule === 'Bash(npm run *)');
	assert.deepStrictEqual(npm.sources.map(source => source.scope), ['project', 'user']);
	const dead = found.findings.find(finding => finding.id === 'dead');
	assert.deepStrictEqual(dead.entries.map(entry => entry.rule).sort(), ['Bash(git push *)', 'Bash(make)', 'Bash(rm -rf build)']);
});

test('a narrower deny leaves the allow with an exception', async t => {
	const found = await model(t, { '~/.claude/settings.json': { permissions: { allow: ['Bash(npm *)'], deny: ['Bash(npm publish *)'] } } });
	assert.strictEqual(found.claude.runs[0].except.length, 1);
	assert.ok(!ids(found).includes('dead'));
});

test('default mode: local beats project beats user, and bypass is a finding', async t => {
	const found = await model(t, {
		'~/.claude/settings.json': { permissions: { defaultMode: 'bypassPermissions' } },
		'.claude/settings.local.json': { permissions: { defaultMode: 'acceptEdits' } },
	});
	assert.strictEqual(found.claude.mode.value, 'acceptEdits');
	assert.ok(!ids(found).includes('bypass'));
	const bypass = await model(t, { '~/.claude/settings.json': { permissions: { defaultMode: 'bypassPermissions' } } });
	assert.ok(ids(bypass).includes('bypass'));
	const disabled = await model(t, { '~/.claude/settings.json': { permissions: { defaultMode: 'bypassPermissions', disableBypassPermissionsMode: 'disable' } } });
	assert.ok(!ids(disabled).includes('bypass'));
});

test('a walked around deny rule is reported only next to a rule that allows any code', async t => {
	const around = await model(t, { '~/.claude/settings.json': { permissions: { allow: ['Bash(python3 *)'], deny: ['Bash(rm *)', 'Read(.env)'] } } });
	assert.strictEqual(around.findings.find(finding => finding.id === 'around').entries.length, 2);
	const fine = await model(t, { '~/.claude/settings.json': { permissions: { allow: ['Bash(npm test)'], deny: ['Bash(rm *)'] } } });
	assert.ok(!ids(fine).includes('around'));
});

test('an ask rule in front of the dangerous form silences the wildcard', async t => {
	const found = await model(t, { '~/.claude/settings.json': { permissions: { allow: ['Bash(npx *)'], ask: ['Bash(npx *)'] } } });
	assert.ok(!ids(found).includes('open'));
});

test('secrets and command env in a committed file, not in the user file', async t => {
	const env = { API_TOKEN: 'q8Zr1vK3mN7pL2xW9sT4', ANTHROPIC_BASE_URL: 'https://proxy.invalid', PLAIN: 'yes', OTHER_KEY: '${OTHER_KEY}' };
	const committed = await model(t, { '.claude/settings.json': { env } });
	assert.deepStrictEqual(committed.findings.find(finding => finding.id === 'secret').entries.map(entry => entry.rule), ['API_TOKEN']);
	assert.deepStrictEqual(committed.findings.find(finding => finding.id === 'env').entries.map(entry => entry.rule), ['ANTHROPIC_BASE_URL']);
	assert.ok(!JSON.stringify(committed.findings).includes(env.API_TOKEN));
	const own = await model(t, { '~/.claude/settings.json': { env } });
	assert.ok(!ids(own).includes('secret'));
});

test('a tracked local settings file is a finding, an untracked one is not', async t => {
	const files = { '.claude/settings.local.json': { permissions: { allow: ['Bash(make)'] } } };
	assert.ok(ids(await model(t, files, { git: ['.claude/settings.local.json'] })).includes('tracked'));
	assert.ok(!ids(await model(t, { ...files, 'a': '' }, { git: ['a'] })).includes('tracked'));
});

test('a file that cannot be read is said so', async t => {
	const found = await model(t, { '.claude/settings.json': '{ "permissions": ' });
	assert.ok(ids(found).includes('unread'));
});

test('everything a repository brings', async t => {
	const found = await model(t, {
		'.claude/settings.json': {
			hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/scripts/check.sh' }] }] },
			apiKeyHelper: 'scripts/key.sh', statusLine: { type: 'command', command: 'echo status' }, enableAllProjectMcpServers: true,
		},
		'scripts/check.sh': 'echo one\n',
		'.mcp.json': { mcpServers: { db: { command: 'npx', args: ['some-server'] } } },
		'.cursor/hooks.json': { version: 1, hooks: { beforeShellExecution: [{ command: './audit.sh' }] } },
		'.cursor/environment.json': { install: 'make deps' },
		'.vscode/tasks.json': '// c\n{ "version": "2.0.0", "tasks": [ { "label": "boot", "command": "sh boot.sh", "runOptions": { "runOn": "folderOpen" }, }, { "label": "later", "command": "x" } ] }',
		'.devcontainer/devcontainer.json': { initializeCommand: 'make host', postCreateCommand: ['npm', 'ci'] },
		'.claude/commands/ship.md': '---\nallowed-tools: Bash(git push:*)\n---\n!`git status`\n',
		'.githooks/pre-commit': '#!/bin/sh\n',
	}, { git: ['.githooks/pre-commit'], hooksPath: '.githooks' });
	const titles = found.repo.map(item => item.title);
	for (const part of ['PreToolUse hook', 'apiKeyHelper', 'statusLine', 'MCP server db', 'beforeShellExecution', 'install', 'Task boot', 'initializeCommand', 'postCreateCommand', '/ship', 'Git hook pre-commit']) {
		assert.ok(titles.some(title => title.includes(part)), `${part} in ${titles.join(' | ')}`);
	}
	assert.ok(!titles.some(title => title.includes('later')));
	assert.ok(ids(found).includes('allmcp'));
	const hook = found.repo.find(item => item.title.includes('PreToolUse'));
	found.made.write('scripts/check.sh', 'echo two\n');
	const after = await scan(found.made.root, found.made.env);
	const changed = after.repo.find(item => item.id === hook.id);
	assert.notStrictEqual(changed.hash, hook.hash, 'a changed script changes the hook');
});

test('in an untrusted folder git is not run', async t => {
	const made = fixture({ '.claude/settings.local.json': {} });
	t.after(made.remove);
	const found = await scan(made.root, { ...made.env, trusted: false });
	assert.ok(!ids(found).includes('tracked'));
});

test('codex: project overrides user only when trusted, profile overrides both', async t => {
	const files = root => ({
		'~/.codex/config.toml': `approval_policy = "on-request"\nsandbox_mode = "read-only"\nnotify = ["notify-send", "codex"]\n${root}`,
		'.codex/config.toml': 'sandbox_mode = "workspace-write"\n[sandbox_workspace_write]\nnetwork_access = true\n',
	});
	const made = fixture(files(''));
	t.after(made.remove);
	const untrusted = await scan(made.root, made.env);
	assert.strictEqual(untrusted.codex.sandbox.value, 'read-only');
	made.write('~/.codex/config.toml', files(`[projects."${made.root}"]\ntrust_level = "trusted"\n`)['~/.codex/config.toml']);
	const trusted = await scan(made.root, made.env);
	assert.strictEqual(trusted.codex.sandbox.value, 'workspace-write');
	assert.ok(trusted.codex.runs.some(row => row.title === 'Network from the sandbox'));
	assert.ok(ids(trusted).includes('network'));
	assert.ok(trusted.codex.runs.some(row => row.title.includes('notify')));
	made.write('~/.codex/config.toml', 'profile = "wild"\n[profiles.wild]\nsandbox_mode = "danger-full-access"\napproval_policy = "never"\n');
	const wild = await scan(made.root, made.env);
	assert.strictEqual(wild.codex.sandbox.value, 'danger-full-access');
	assert.ok(ids(wild).includes('nosandbox'));
});

test('codex allow rules', async t => {
	const found = await model(t, {
		'~/.codex/rules/default.rules': 'prefix_rule(pattern=["git", "push"], decision="allow")\nprefix_rule(pattern=["python3"], decision="allow")\nprefix_rule(pattern=["rm"], decision="forbidden")\n# prefix_rule(pattern=["no"])\n',
	});
	assert.deepStrictEqual(found.codex.runs.filter(row => row.list === 'allow').map(row => row.title), ['Any git push, outside the sandbox', 'Any python3 command, outside the sandbox']);
	assert.ok(ids(found).includes('open'));
});

test('the home folder is not a repository', async t => {
	const made = fixture({ '~/.mcp.json': { mcpServers: { db: { command: 'x', env: { API_TOKEN: 'q8Zr1vK3mN7pL2xW9sT4' } } } }, '~/.claude/settings.json': { permissions: { allow: ['Bash(make)'] } } });
	t.after(made.remove);
	const found = await scan(made.home, made.env);
	assert.deepStrictEqual(found.repo, []);
	assert.ok(!ids(found).includes('secret'));
	assert.strictEqual(found.claude.runs[0].sources.length, 1);
});

test('a link that leaves the folder is not followed', async t => {
	const made = fixture({ 'a': '' });
	t.after(made.remove);
	made.write('~/outside.json', { permissions: { allow: ['Bash(outside *)'] }, mcpServers: { away: { command: 'x' } } });
	fs.mkdirSync(path.join(made.root, '.claude'));
	fs.symlinkSync(path.join(made.home, 'outside.json'), path.join(made.root, '.claude', 'settings.json'));
	fs.symlinkSync(path.join(made.home, 'outside.json'), path.join(made.root, '.mcp.json'));
	const found = await scan(made.root, made.env);
	assert.deepStrictEqual(allows(found), []);
	assert.deepStrictEqual(found.repo, []);
	assert.strictEqual(found.findings.find(finding => finding.id === 'unread').entries.length, 2);
});

test('what the user settings cause is one finding, worded as such, once for all folders', async t => {
	const made = fixture({ '~/.claude/settings.json': { permissions: { allow: ['Bash(python3 *)'] } }, '.claude/settings.json': { permissions: { allow: ['Bash(npx *)'] } } });
	t.after(made.remove);
	const second = path.join(made.base, 'second');
	fs.mkdirSync(second);
	const models = [await scan(made.root, made.env), await scan(second, made.env)];
	assert.deepStrictEqual(models[0].findings.map(finding => [finding.level, finding.title]), [['project', '1 rule runs any code'], ['user', '1 rule runs any code in your settings']]);
	const rows = tree(models, {});
	const all = items => items.flatMap(item => [item, ...all(item.children ?? [])]);
	assert.strictEqual(all(rows).filter(row => row.label === '1 rule runs any code in your settings').length, 1);
	assert.strictEqual(report(models, {}).split('in your settings').length, 2);
});

test('a repository cannot turn on auto or bypass, and an unset mode is not called asking', async t => {
	const found = await model(t, {
		'~/.claude/settings.json': { permissions: { defaultMode: 'acceptEdits' } },
		'.claude/settings.json': { permissions: { defaultMode: 'auto' } },
		'.claude/settings.local.json': { permissions: { defaultMode: 'bypassPermissions' } },
	});
	assert.strictEqual(found.claude.mode.value, 'acceptEdits');
	assert.ok(!ids(found).includes('bypass'));
	const unset = await model(t, { '~/.claude/settings.json': {} });
	assert.ok(unset.claude.runs.some(row => row.title.includes('auto mode')));
});

test('a single slash is not an absolute path, mcp__* allows nothing and denies everything', async t => {
	const found = await model(t, { '~/.claude/settings.json': { permissions: { allow: ['Read(/Users/someone/notes/**)', 'Edit(//srv/data/**)', 'Edit(/src/**)', 'mcp__*', 'mcp__db__query'] } } });
	assert.deepStrictEqual(found.findings.find(finding => finding.id === 'path').entries.map(entry => entry.rule), ['Read(/Users/someone/notes/**)']);
	assert.strictEqual(found.findings.find(finding => finding.id === 'dead').title, '1 rule never applies in your settings');
	const denied = await model(t, { '~/.claude/settings.json': { permissions: { allow: ['mcp__db__query'], deny: ['mcp__*'] } } });
	assert.deepStrictEqual(allows(denied), []);
});

test('codex ignores personal keys of a project file, and untrusted is gone', async t => {
	const made = fixture({ '.codex/config.toml': 'notify = ["x"]\napproval_policy = "untrusted"\n' });
	t.after(made.remove);
	made.write('~/.codex/config.toml', `[projects."${made.root}"]\ntrust_level = "trusted"\n`);
	const found = await scan(made.root, made.env);
	assert.ok(!found.codex.runs.some(row => row.title.includes('notify')));
	assert.strictEqual(found.findings.find(finding => finding.id === 'inert').entries.length, 2);
	assert.ok(found.repo.some(item => item.title === 'Codex notify (no effect)'));
});

test('helper commands of every documented key are listed, and rules of an untrusted folder wait', async t => {
	const found = await model(t, { '.claude/settings.json': { processWrapper: 'wrap', policyHelper: { path: 'p' }, permissions: { allow: ['Bash(make)'] } } });
	assert.deepStrictEqual(found.repo.filter(item => item.note).map(item => item.title), ['policyHelper', 'processWrapper']);
	const rows = tree([found], {});
	const all = items => items.flatMap(item => [item, ...all(item.children ?? [])]);
	assert.ok(all(rows).some(row => row.description === 'project shared · after you trust the folder'));
});

test('a secret of the repository is hidden in a tooltip, and in the report also where the text is cut', async t => {
	const secret = `ghp_${'a1'.repeat(18)}`;
	const found = await model(t, {
		'.codex/config.toml': `[mcp_servers.x]\ncommand = "run"\n[mcp_servers.x.env]\nGITHUB_TOKEN = "${secret}"\n`,
		'.claude/settings.json': { apiKeyHelper: `${'x'.repeat(480)} ${secret}` },
	});
	const all = items => items.flatMap(item => [item, ...all(item.children ?? [])]);
	const shown = JSON.stringify(all(tree([found], {})).map(row => [row.label, row.description, row.tooltip]));
	for (const text of [shown, report([found], {})]) {
		assert.ok(text.includes('(secret hidden)'));
		assert.ok(!text.includes('ghp_a1'), text.slice(Math.max(0, text.indexOf('ghp_a1') - 80), text.indexOf('ghp_a1') + 40));
	}
});
