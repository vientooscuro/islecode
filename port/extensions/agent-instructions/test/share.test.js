'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { scratch } = require('./fixture');
const { buildModel } = require('../lib/model');
const { sharePlans, apply } = require('../lib/share');

test('shares by link or import and never overwrites', async t => {
	const space = scratch({ 'AGENTS.md': 'a', 'CLAUDE.md': 'c', '.claude/skills/x/SKILL.md': 's' }, {});
	t.after(space.remove);
	const model = await buildModel(space.root, { home: space.home, env: {} });
	const append = sharePlans(model, 'AGENTS.md', ['claude']);
	assert.deepEqual(append.map(plan => plan.label), ['Add @AGENTS.md to CLAUDE.md']);
	await apply(space.root, append[0].op);
	assert.equal(fs.readFileSync(path.join(space.root, 'CLAUDE.md'), 'utf8'), 'c\n\n@AGENTS.md\n');
	const [skill] = sharePlans(model, '.claude/skills/x/SKILL.md', ['codex']);
	await apply(space.root, skill.op);
	assert.equal(fs.readFileSync(path.join(space.root, '.agents/skills/x/SKILL.md'), 'utf8'), 's');
	await assert.rejects(apply(space.root, { type: 'create', path: 'AGENTS.md', content: 'x' }));
	fs.symlinkSync(space.home, path.join(space.root, 'out'));
	await assert.rejects(apply(space.root, { type: 'create', path: 'out/AGENTS.md', content: 'x' }), /outside/);
});
