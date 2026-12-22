'use strict';

const { dirname, isAbsolute, join, resolve } = require('node:path');
const { failure, EDIT_SCHEME } = require('../errors');

const PROJECT = /\.(csproj|fsproj|vbproj)$/;
const step = (ctx, args) => ({ command: 'dotnet', args, cwd: ctx.dir, matcher: '$msCompile' });

/** `dotnet` needs the file named when a folder has several. */
const target = ctx => ctx.files.find(name => /\.slnx?$/.test(name)) ?? ctx.files.find(name => PROJECT.test(name));
const build = async ctx => [step(ctx, ['build', target(ctx)])];

/** The project to start: of a solution, or among several, those that make an executable. */
async function project(ctx) {
	let paths = ctx.files.filter(name => PROJECT.test(name));
	if (!paths.length) {
		const solution = await ctx.fs.read(join(ctx.dir, target(ctx)));
		paths = [...solution.matchAll(/"([^"]+\.(?:cs|fs|vb)proj)"/g)].map(match => match[1].replaceAll('\\', '/'));
	}
	let items = paths.map(path => ({ label: path, path: resolve(ctx.dir, path) }));
	if (items.length > 1) {
		const texts = await Promise.all(items.map(item => ctx.fs.read(item.path)));
		const programs = items.filter((_, i) => /<OutputType>\s*(Win)?Exe\s*<|Sdk="Microsoft\.NET\.Sdk\.(Web|Worker)"/i.test(texts[i]));
		if (programs.length) items = programs;
	}
	if (!items.length) throw failure(`${ctx.name} has no project to start.`, ...EDIT_SCHEME);
	return (await ctx.pick('project', items, 'Select .NET Project')).path;
}

async function run(ctx) {
	return { before: await build(ctx), program: async () => step(ctx, ['run', '--project', await project(ctx)]) };
}

async function debug(ctx) {
	return {
		before: await build(ctx),
		async config() {
			const file = await project(ctx);
			const output = await ctx.capture('dotnet', ['build', file, '-c', 'Debug', '-getProperty:TargetPath'], dirname(file));
			const program = output.trim().split(/\r?\n/).pop();
			if (!isAbsolute(program)) throw failure('Cannot tell what this project builds. Specify the program in a scheme.', ...EDIT_SCHEME);
			return { program, args: [], cwd: dirname(file), console: 'internalConsole' };
		},
	};
}

module.exports = { debugger: 'dotnet', build, run, debug };
