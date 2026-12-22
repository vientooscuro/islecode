'use strict';

const { dirname } = require('node:path');
const { failure, EDIT_SCHEME } = require('../errors');

const step = (ctx, args) => ({ command: 'go', args, cwd: ctx.dir, matcher: '$go' });
const build = async ctx => [step(ctx, ['build', './...'])];

/** The main package: the active file's, else the only one, else asked. */
async function main(ctx) {
	const output = await ctx.capture('go', ['list', '-f', '{{if eq .Name "main"}}{{.Dir}}{{end}}', './...']);
	const items = output.split(/\r?\n/).filter(Boolean).map(dir => ({ label: ctx.short(dir), dir }));
	if (!items.length) throw failure(`${ctx.name} has no main package.`, ...EDIT_SCHEME);
	const active = ctx.file && items.find(item => item.dir === dirname(ctx.file));
	return (active ?? await ctx.pick('package', items, 'Select Go Program')).dir;
}

async function run(ctx) {
	return { before: await build(ctx), program: async () => step(ctx, ['run', await main(ctx)]) };
}

async function debug(ctx) {
	return { before: await build(ctx), config: async () => ({ mode: 'debug', program: await main(ctx), cwd: ctx.dir }) };
}

module.exports = { debugger: 'go', build, run, debug };
