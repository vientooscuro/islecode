'use strict';

const { dirname, join } = require('node:path');
const { failure, EDIT_SCHEME } = require('../errors');
const { json, NODE_ENTRIES } = require('../projects');

const LOCKS = [['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['package-lock.json', 'npm']];

/** `packageManager` or a lockfile, here or above up to the workspace folder. */
async function manager(ctx) {
	for (let dir = ctx.dir; ; dir = dirname(dir)) {
		const named = json(await ctx.fs.read(join(dir, 'package.json'))).packageManager?.match(/^(npm|pnpm|yarn|bun)@/)?.[1];
		if (named) return named;
		for (const [lock, name] of LOCKS) {
			if (await ctx.fs.stat(join(dir, lock))) return name;
		}
		if (dir === ctx.folder || dir === dirname(dir)) return 'npm';
	}
}

async function read(ctx) {
	const manifest = json(await ctx.fs.read(join(ctx.dir, 'package.json')));
	return { manifest, scripts: manifest.scripts ?? {}, pm: await manager(ctx) };
}

const script = (ctx, pm, name, matcher) => ({ command: pm, args: ['run', name], cwd: ctx.dir, matcher });

async function build(ctx) {
	const { scripts, pm } = await read(ctx);
	return scripts.build ? [script(ctx, pm, 'build', /\btsc\b/.test(scripts.build) ? '$tsc' : undefined)] : [];
}

/** What starts the program, and whether it needs a build first: `dev` builds by itself. */
async function entry(ctx) {
	const { manifest, scripts, pm } = await read(ctx);
	const name = scripts.start ? 'start' : scripts.dev ? 'dev' : undefined;
	const main = name ? undefined : typeof manifest.main === 'string' ? manifest.main : NODE_ENTRIES.find(file => ctx.files.includes(file));
	if (!name && !main) throw failure(`${ctx.name} has no start or dev script, main file, index.js or server.js.`, ...EDIT_SCHEME);
	const skip = name === 'dev' || (name === 'start' && /\bbuild\b/.test(scripts.prestart ?? ''));
	return { pm, name, main, before: skip ? [] : await build(ctx) };
}

async function run(ctx) {
	const { pm, name, main, before } = await entry(ctx);
	return { before, program: async () => name ? script(ctx, pm, name) : { command: 'node', args: [main], cwd: ctx.dir } };
}

async function debug(ctx) {
	const { pm, name, main, before } = await entry(ctx);
	const start = name ? { runtimeExecutable: pm, runtimeArgs: ['run', name] } : { program: join(ctx.dir, main) };
	return { before, config: async () => ({ ...start, cwd: ctx.dir, console: 'integratedTerminal', skipFiles: ['<node_internals>/**'] }) };
}

module.exports = { debugger: 'node', build, run, debug };
