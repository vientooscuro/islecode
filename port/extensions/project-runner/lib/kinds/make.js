'use strict';

const { join } = require('node:path');
const { executables, built } = require('../binaries');
const { lldb } = require('../lldb');
const { MAKEFILES } = require('../projects');

const build = async ctx => [{ command: 'make', args: [], cwd: ctx.dir, matcher: '$gcc' }];

const chooser = ctx => built(ctx, () => executables(ctx.fs, ctx.dir), 'built no executable.');

async function run(ctx) {
	// The first of these names is the one make reads.
	const name = MAKEFILES.find(candidate => ctx.files.includes(candidate));
	if (/^run[ \t]*:(?!=)/m.test(await ctx.fs.read(join(ctx.dir, name)))) {
		return { before: await build(ctx), program: async () => ({ id: 'program', command: 'make', args: ['run'], cwd: ctx.dir }) };
	}
	const choose = await chooser(ctx);
	return { before: await build(ctx), program: async () => ({ id: 'program', command: await choose(), args: [], cwd: ctx.dir }) };
}

async function debug(ctx) {
	const choose = await chooser(ctx);
	return { before: await build(ctx), config: async () => lldb(ctx, await choose()) };
}

module.exports = { debugger: 'lldb', build, run, debug };
