'use strict';

const { join } = require('node:path');
const { executables, built } = require('../binaries');
const { lldb } = require('../lldb');

const step = (ctx, args) => ({ command: 'zig', args, cwd: ctx.dir, matcher: '$gcc' });
const build = async ctx => [step(ctx, ['build'])];

const chooser = ctx => built(ctx, () => executables(ctx.fs, join(ctx.dir, 'zig-out', 'bin'), 0), 'built no executable in zig-out/bin.');

async function run(ctx) {
	if (/\bstep\(\s*"run"/.test(await ctx.fs.read(join(ctx.dir, 'build.zig')))) {
		return { before: await build(ctx), program: async () => step(ctx, ['build', 'run']) };
	}
	const choose = await chooser(ctx);
	return { before: await build(ctx), program: async () => ({ id: 'program', command: await choose(), args: [], cwd: ctx.dir }) };
}

async function debug(ctx) {
	const choose = await chooser(ctx);
	return { before: await build(ctx), config: async () => lldb(ctx, await choose()) };
}

module.exports = { debugger: 'lldb', build, run, debug };
