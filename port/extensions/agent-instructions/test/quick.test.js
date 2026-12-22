'use strict';
const { test } = require('node:test');
const { quick, long } = require('../../agent-workspace/test/quick');
const fs = require('node:fs');
const { scratch } = require('./fixture');
const { manifests } = require('../lib/commands');
const { parse } = require('../lib/markdown');
const { findSecrets } = require('../lib/secrets');

test('hostile instruction files and task files are read in linear time', async t => {
	await quick(['a.', 'a-', 'env.', 'sk-', 'eyJ'].map(unit => long(unit)), text => findSecrets([text]));
	await quick(['`', '``a`', '@a.', '@a....', '](', '('].map(unit => long(unit)), parse);
	for (const name of ['Makefile', 'justfile', 'Taskfile.yml', '.cargo/config.toml']) {
		const made = scratch({ [name]: '' });
		t.after(made.remove);
		await quick(['\n', '\r\n', 'a\n', '\n ', `${'a'.repeat(1900)}\n`, `${'$'.repeat(1900)}\n`].map(unit => long(unit)), text => {
			fs.writeFileSync(`${made.root}/${name}`, (name.startsWith('.') ? '[alias]\n' : '') + text);
			return manifests(made.root, [name]);
		});
	}
});
