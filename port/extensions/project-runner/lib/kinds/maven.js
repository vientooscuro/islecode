'use strict';

const { join } = require('node:path');
const { wrapper, mainClass, launch } = require('./jvm-main');

const step = async (ctx, args) => ({ command: await wrapper(ctx, 'mvn', 'mvnw'), args, cwd: ctx.dir });
const build = async ctx => [await step(ctx, ['compile'])];

async function run(ctx) {
	const spring = /spring-boot/.test(await ctx.fs.read(join(ctx.dir, 'pom.xml')));
	return {
		before: await build(ctx),
		program: async () => step(ctx, spring ? ['spring-boot:run'] : ['compile', 'exec:java', `-Dexec.mainClass=${await mainClass(ctx)}`]),
	};
}

async function debug(ctx) {
	return { before: await build(ctx), config: () => launch(ctx) };
}

module.exports = { debugger: 'jvm', build, run, debug };
