'use strict';

const { join } = require('node:path');
const { failure, EDIT_SCHEME } = require('../errors');
const { lldb } = require('../lldb');

const step = (ctx, args) => ({ command: 'swift', args, cwd: ctx.dir });
const build = async ctx => [step(ctx, ['build'])];

async function choose(ctx) {
	const { products = [], targets = [] } = JSON.parse(await ctx.capture('swift', ['package', 'describe', '--type', 'json']));
	const names = products.filter(item => item.type && 'executable' in item.type).map(item => item.name);
	const items = (names.length ? names : targets.filter(item => item.type === 'executable').map(item => item.name)).map(label => ({ label }));
	if (!items.length) throw failure(`${ctx.name} has no executable product.`, ...EDIT_SCHEME);
	return (await ctx.pick('product', items, 'Select Swift Executable')).label;
}

async function run(ctx) {
	return { before: await build(ctx), program: async () => step(ctx, ['run', '--skip-build', await choose(ctx)]) };
}

async function debug(ctx) {
	return {
		before: await build(ctx),
		async config() {
			const name = await choose(ctx);
			const dir = (await ctx.capture('swift', ['build', '--show-bin-path'])).trim();
			return lldb(ctx, join(dir, ctx.platform === 'win32' ? name + '.exe' : name));
		},
	};
}

module.exports = { debugger: 'lldb', build, run, debug };
