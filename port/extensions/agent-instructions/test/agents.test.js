'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { scratch } = require('./fixture');
const { buildModel } = require('../lib/model');
const { plan, readers, flatten } = require('../lib/agents');
const { tree } = require('../lib/tree');
const { transcript } = require('../lib/transcript');
const editor = require('../lib/editor');
const { classify } = require('../lib/kinds');

const paths = items => flatten(items).map(item => item.file.path);

const workspace = () => scratch({
	'AGENTS.md': '# Rules\n\nUse tabs.\n',
	'CLAUDE.md': '@AGENTS.md\n@docs/extra.md\nSee `@nothing/here.md`.\n@~/private.md\n',
	'docs/extra.md': 'Extra.\n',
	'src/AGENTS.md': 'Nested.\n',
	'src/main.ts': '',
	'.claude/rules/ts.md': '---\npaths:\n  - "src/**/*.ts"\n---\nTypes.\n',
	'.claude/rules/go.md': '---\npaths: "**/*.go"\n---\nGo.\n',
	'.cursor/rules/all.mdc': '---\nalwaysApply: true\n---\nAll.\n',
	'.cursor/rules/ts.mdc': '---\nglobs: *.ts\n---\nTs.\n',
	'.github/copilot-instructions.md': 'Copilot.\n',
	'.github/instructions/web.instructions.md': '---\napplyTo: "**/*.ts,**/*.tsx"\n---\nWeb.\n',
	'.claude/skills/release/SKILL.md': '---\nname: release\ndescription: Ships it.\n---\nSteps.\n',
}, { '.claude/CLAUDE.md': 'mine', '.codex/AGENTS.md': 'mine too', 'private.md': 'do not read me' });

test('each agent loads its own files in order', async t => {
	const { root, home, remove } = workspace();
	t.after(remove);
	const model = await buildModel(root, { home, env: {} });
	const claude = plan(model, 'claude', 'src/main.ts');
	assert.deepEqual(paths(claude.always), ['~/.claude/CLAUDE.md', 'CLAUDE.md', 'AGENTS.md', 'docs/extra.md', '~/private.md', '.claude/rules/ts.md']);
	assert.deepEqual(paths(claude.onDemand), ['.claude/rules/go.md', '.claude/skills/release/SKILL.md']);
	assert.deepEqual(paths(plan(model, 'codex', 'src/main.ts').always), ['~/.codex/AGENTS.md', 'AGENTS.md']);
	assert.deepEqual(paths(plan(model, 'codex', 'src/main.ts').onDemand), ['src/AGENTS.md']);
	assert.deepEqual(paths(plan(model, 'cursor', 'src/main.ts').always), ['AGENTS.md', 'src/AGENTS.md', '.cursor/rules/all.mdc', '.cursor/rules/ts.mdc']);
	assert.deepEqual(paths(plan(model, 'copilot', 'src/main.ts').always),
		['~/.claude/CLAUDE.md', '.github/instructions/web.instructions.md', '.claude/rules/ts.md', '.github/copilot-instructions.md', 'AGENTS.md', 'CLAUDE.md']);
});

test('Claude Code reads AGENTS.md only without a CLAUDE.md', async t => {
	const { root, home, remove } = scratch({ 'AGENTS.md': 'x', 'sub/AGENTS.md': 'y', 'sub/a.js': '' });
	t.after(remove);
	const model = await buildModel(root, { home, env: {} });
	assert.deepEqual(paths(plan(model, 'claude', 'sub/a.js').always), ['AGENTS.md', 'sub/AGENTS.md']);
	assert.deepEqual(paths(plan(model, 'claude', '', { claudeReadsAgentsMd: 'never' }).always), []);
});

test('a linked CLAUDE.md is one file, shown with its target', async t => {
	const { root, home, remove } = scratch({ 'AGENTS.md': 'x', 'CLAUDE.md': { link: 'AGENTS.md' } });
	t.after(remove);
	const model = await buildModel(root, { home, env: {} });
	assert.deepEqual(paths(plan(model, 'claude', '').always), ['CLAUDE.md']);
	assert.deepEqual(readers(model).get(model.files.get('AGENTS.md')), ['claude', 'codex', 'cursor', 'copilot']);
	const claude = tree(model, '')[0];
	assert.match(claude.children[0].description, /→ AGENTS\.md/);
	assert.equal(claude.children[0].partial, false);
});

test('a user file is sized and never read', async t => {
	const { root, home, remove } = workspace();
	t.after(remove);
	const model = await buildModel(root, { home, env: {} });
	const text = transcript('claude', 'src/main.ts', plan(model, 'claude', 'src/main.ts'));
	assert.doesNotMatch(text, /do not read me|^mine$/m);
	assert.match(text, /===== AGENTS\.md =====\n# Rules/);
	assert.match(text, /===== ~\/private\.md \(outside the workspace, not copied/);
	assert.match(text, /- release: Ships it\./);
});

test('a link that leaves the workspace brings no text in', async t => {
	const { root, home, remove } = scratch({ 'AGENTS.md': { link: '../home/secret' } }, { secret: 'hidden' });
	t.after(remove);
	const model = await buildModel(root, { home, env: {} });
	assert.equal(model.files.get('AGENTS.md').text, undefined);
});

test('the tree marks what only some agents see', async t => {
	const { root, home, remove } = workspace();
	t.after(remove);
	const model = await buildModel(root, { home, env: {} });
	const rows = tree(model, 'src/main.ts');
	assert.deepEqual(rows.map(row => row.label), ['Claude Code', 'Codex', 'Cursor', 'Copilot']);
	assert.match(rows[0].description, /^≈ \d+ · 6 files$/);
	const rule = rows[2].children.find(row => row.label === 'all.mdc');
	assert.match(rule.description, /only Cursor/);
	assert.equal(rule.context, 'instruction');
	const skill = rows[0].children.at(-1).children.find(row => row.label === 'release (skill)');
	assert.equal(skill.context, 'instruction shareable');
});

test('editor features: links, completion and the lens', async t => {
	const { root, home, remove } = workspace();
	t.after(remove);
	const model = await buildModel(root, { home, env: {} });
	assert.deepEqual(editor.links(model, 'AGENTS.md', 'Read `docs/extra.md` and [main](src/main.ts#L1).').map(link => link.target), ['docs/extra.md', 'src/main.ts']);
	assert.deepEqual(editor.completions(model, 'AGENTS.md', 'see `src/ma').map(item => item.label), ['AGENTS.md', 'main.ts']);
	assert.ok(editor.completions(model, 'src/AGENTS.md', '@../do').some(item => item.label === 'docs'));
	assert.ok(editor.completions(model, 'src/AGENTS.md', '@').some(item => item.label === 'main.ts'));
	assert.match(editor.lens(model, 'AGENTS.md', 'abcd'.repeat(800)), /^≈ 800 tokens · loaded by Claude Code, Codex, Cursor, Copilot$/);
});

test('paths are classified', () => {
	assert.equal(classify('a/.claude/skills/x/SKILL.md').kind, 'skill');
	assert.equal(classify('a/.claude/CLAUDE.md').dir, 'a');
	assert.equal(classify('README.md'), undefined);
});
