'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { compose, SUMMARY, NOT_TESTED } = require('../lib/brief');
const { fill, templates } = require('../lib/template');
const { redact, code, text } = require('../lib/safe');
const { gather } = require('../lib/facts');
const { temporary, write } = require('./helpers');

const repo = { root: '/r', base: 'a'.repeat(40), ref: 'main', numbers: [{ path: 'src/app/a.js', added: 3, removed: 1 }], commits: [{ sha: 'abc1234', subject: 'Add @someone fixes #1' }], total: 1, uncommitted: 0 };
const run = { root: '/r', passed: true, label: 'uncommitted changes', changed: 1, uncovered: [], steps: [{ command: 'node --test', exit: 0 }] };
const headings = out => out.split('\n').filter(line => line.startsWith('## ')).map(line => line.slice(3));

test('sections without facts are left out, and the summary is for the person', () => {
	const out = compose({ repo });
	assert.ok(out.startsWith(SUMMARY));
	assert.deepEqual(headings(out), ['What Changed', 'How It Was Tested', 'Commits']);
	assert.match(out, /1 file, \+3 -1, 1 commit against `main`/);
	assert.match(out, /`src\/app`: 1 file/);
	assert.ok(out.includes(NOT_TESTED));
	assert.ok(out.includes('`Add @someone fixes #1`'), 'a subject cannot mention or close anything');
});

test('all sections come in the reading order', () => {
	const out = compose({
		repo,
		review: { files: [{ path: 'src/app/a.js', added: 3, removed: 1, group: 'read', line: 2, signals: [{ id: 'api', label: 'Public API or schema change', line: 7, detail: 'export function a' }] }] },
		tests: { run, outdated: false },
		dependencies: { added: [{ name: 'left-pad', version: '1.0.0', file: 'package.json', findings: [{ title: 'From git', detail: 'https://user:hunter2secret@host.invalid/x' }] }], major: [], transitive: [] },
		migrations: { files: [{ path: 'db/migrations/1.sql', findings: [{ line: 1, title: 'Lock', message: 'locks the table' }] }] },
		conflicts: { base: 'main', files: ['src/app/a.js'] },
		plans: [{ path: 'docs/plan.md', steps: [{ line: 3, text: 'Do it' }] }],
		unread: [],
	});
	assert.deepEqual(headings(out), ['What Changed', 'Read Closely', 'How It Was Tested', 'New Dependencies and Migrations', 'API or Schema Changes', 'Conflicts With the Default Branch', 'Plan Steps Completed', 'Commits']);
	assert.ok(out.includes('`src/app/a.js:7`'));
	assert.ok(!out.includes('hunter2secret'));
	assert.ok(!out.includes(NOT_TESTED));
});

test('a run of an earlier state or of another folder is no evidence', () => {
	for (const tests of [{ run, outdated: true }, { run: { ...run, moved: true } }, { run: { ...run, root: '/other' } }]) {
		assert.ok(compose({ repo, tests }).includes(NOT_TESTED));
	}
	assert.match(compose({ repo, tests: { run: { ...run, passed: false, steps: [{ command: 'x', exit: 2 }] } } }), /\*\*Failed\*\*[\s\S]*exit 2/);
});

test('untrusted text is inert and secrets are blanked', () => {
	assert.equal(code('a`b'), '``a`b``');
	assert.equal(code('x\n## Injected'), '`x ## Injected`');
	assert.equal(text('[x](u) <img> @team'), '\\[x\\](u) \\<img\\> @<!-- -->team');
	assert.equal(redact(`ghp_${'a'.repeat(36)}`), '[redacted]');
	assert.equal(redact('API_KEY=abcdefgh123'), 'API_KEY=[redacted]');
	assert.equal(redact('Authorization: Bearer abcdefgh123'), 'Authorization: Bearer [redacted]');
});

test('a template keeps its text and gets facts under the headings it knows', () => {
	const template = '<!--\n## Summary\n-->\n## Description\n\n<!-- why -->\n\n## Checklist\n\n- [ ] Docs\n\n## How Has This Been Tested?\n';
	const out = compose({ repo }, template);
	assert.match(out, /## Description\n\n<!-- why -->\n\n_Summary:[\s\S]*## Checklist\n\n- \[ \] Docs\n\n## How Has This Been Tested\?\n\nNot tested/);
	assert.deepEqual(headings(out).slice(-2), ['What Changed', 'Commits']);
	assert.ok(out.includes('<!--\n## Summary\n-->'));
	const lines = template.trimEnd().split('\n');
	const filled = fill(template, new Map([['tested', 'T']])).text.split('\n');
	assert.deepEqual(filled.slice(0, lines.length), lines);
});

test('templates are found in the usual places and never outside the repository', async t => {
	const root = temporary(t);
	const outside = temporary(t);
	write(outside, { 'secret.md': 'outside' });
	assert.deepEqual(await templates(root), []);
	fs.mkdirSync(path.join(root, '.github'));
	fs.symlinkSync(path.join(outside, 'secret.md'), path.join(root, '.github', 'pull_request_template.md'));
	assert.deepEqual(await templates(root), []);
	write(root, { '.github/PULL_REQUEST_TEMPLATE/a.md': 'A', '.github/PULL_REQUEST_TEMPLATE/b.md': 'B' });
	assert.deepEqual((await templates(root)).map(entry => entry.name), ['a.md', 'b.md']);
	write(root, { 'docs/pull_request_template.md': 'D' });
	assert.equal((await templates(root))[0].text, 'D');
});

test('a linked template is read only when it leads to a tracked file outside .git', async t => {
	const root = temporary(t);
	write(root, { 'real/pull_request_template.md': 'token: abcdefgh123', '.git/config': 'private' });
	const link = path.join(root, '.github');
	fs.symlinkSync(path.join(root, 'real'), link);
	assert.deepEqual(await templates(root), []);
	const found = await templates(root, async file => file === 'real/pull_request_template.md');
	assert.equal(found[0].text, 'token: [redacted]');
	fs.unlinkSync(link);
	fs.mkdirSync(link);
	fs.symlinkSync(path.join(root, '.git', 'config'), path.join(link, 'pull_request_template.md'));
	assert.deepEqual(await templates(root, async () => true), []);
});

test('API Contract findings replace Review Map signals of the same file', async () => {
	const signal = detail => ({ id: 'api', label: 'API', line: 1, detail });
	const review = { files: [{ path: 'openapi.yaml', added: 1, removed: 1, group: 'read', signals: [signal('Schema or declaration file')] }, { path: 'a.proto', added: 1, removed: 0, group: 'read', signals: [signal('Another schema')] }] };
	const api = { brief: async () => ({ files: [{ path: 'openapi.yaml', findings: [{ rule: 'x', severity: 'breaking', line: 9, title: 'Breaking', message: 'Clients that call "GET /a" now fail.' }] }] }) };
	const facts = await gather({ getExtension: id => (id === 'rscode.api-contract' ? { activate: async () => api } : undefined) }, repo);
	const section = compose({ ...facts, review }).split('## API or Schema Changes')[1].split('\n## ')[0];
	assert.match(section, /`openapi\.yaml:9` Breaking: Clients that call "GET \/a" now fail\./);
	assert.ok(!section.includes('Schema or declaration file'));
	assert.ok(section.includes('`a.proto:1` Another schema'));
});

test('a missing tool is skipped, a failing or hanging one is named', async () => {
	const tools = {
		'rscode.plans': { activate: async () => ({ brief: async (root, { base }) => [root, base] }) },
		'rscode.worktrees': { activate: async () => Promise.reject(new Error('broken')) },
		'rscode.review-map': { activate: () => new Promise(() => {}) },
		'rscode.affected-tests': { activate: async () => undefined },
	};
	const facts = await gather({ getExtension: id => tools[id] }, repo, { timeout: 20 });
	assert.deepEqual(facts.plans, ['/r', repo.base]);
	assert.deepEqual(facts.unread, ['Review Map', 'Worktrees']);
	assert.equal(facts.tests, undefined);
});
