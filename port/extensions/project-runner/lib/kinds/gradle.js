'use strict';

const { join } = require('node:path');
const { failure, EDIT_SCHEME } = require('../errors');
const { wrapper, launch } = require('./jvm-main');

const step = async (ctx, task) => ({ command: await wrapper(ctx, 'gradle', 'gradlew'), args: ['--console=plain', task], cwd: ctx.dir, id: task });
// `build` would also run the tests.
const build = async ctx => [await step(ctx, 'assemble')];

async function run(ctx) {
	const script = await ctx.fs.read(join(ctx.dir, 'build.gradle.kts')) + await ctx.fs.read(join(ctx.dir, 'build.gradle'));
	const task = /org\.springframework\.boot/.test(script) ? 'bootRun'
		: /\bapplication\b|mainClass/.test(script) ? 'run' : undefined;
	if (!task) throw failure(`${ctx.name} applies neither the application nor the Spring Boot plugin, so it cannot be run.`, ...EDIT_SCHEME);
	return { before: await build(ctx), program: () => step(ctx, task) };
}

async function debug(ctx) {
	return { before: await build(ctx), config: () => launch(ctx) };
}

module.exports = { debugger: 'jvm', build, run, debug };
