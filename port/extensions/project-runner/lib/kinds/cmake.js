'use strict';

const { join, resolve } = require('node:path');
const { failure, EDIT_SCHEME } = require('../errors');
const { lldb } = require('../lldb');

const CANDIDATES = ['build', 'cmake-build-debug', 'out/build'];

/** A folder that is already configured, else `build`. */
async function folder(ctx) {
	for (const name of CANDIDATES) {
		if (await ctx.fs.stat(join(ctx.dir, name, 'CMakeCache.txt'))) return join(ctx.dir, name);
	}
	return join(ctx.dir, 'build');
}

async function build(ctx) {
	const dir = await folder(ctx);
	const cached = await ctx.fs.stat(join(dir, 'CMakeCache.txt'));
	// The File API answers a query that is there when CMake configures.
	await ctx.fs.write(join(dir, '.cmake', 'api', 'v1', 'query', 'codemodel-v2'), '');
	return [
		// An existing folder keeps the build type the user chose.
		{ id: 'configure', command: 'cmake', args: ['-S', ctx.dir, '-B', dir, ...cached ? [] : ['-DCMAKE_BUILD_TYPE=Debug']], cwd: ctx.dir, matcher: '$gcc' },
		{ id: 'build', command: 'cmake', args: ['--build', dir, '--config', 'Debug'], cwd: ctx.dir, matcher: '$gcc' },
	];
}

/** The executable targets of the File API reply. */
async function executable(ctx) {
	const dir = await folder(ctx);
	const reply = join(dir, '.cmake', 'api', 'v1', 'reply');
	const read = async name => JSON.parse(await ctx.fs.read(join(reply, name), 16 << 20) || '{}');
	const index = (await ctx.fs.list(reply)).map(entry => entry.name).filter(name => name.startsWith('index-')).sort().at(-1);
	const model = index && (await read(index)).objects?.find(item => item.kind === 'codemodel')?.jsonFile;
	const configurations = model ? (await read(model)).configurations ?? [] : [];
	const configuration = configurations.find(item => item.name === 'Debug') ?? configurations[0];
	const targets = await Promise.all((configuration?.targets ?? []).map(item => read(item.jsonFile)));
	const items = targets.filter(target => target.type === 'EXECUTABLE' && target.artifacts?.length)
		.map(target => ({ label: target.name, program: resolve(dir, target.artifacts[0].path) }));
	if (!items.length) throw failure(`${ctx.name} builds no executable.`, ...EDIT_SCHEME);
	return (await ctx.pick('target', items, 'Select CMake Executable')).program;
}

async function run(ctx) {
	return { before: await build(ctx), program: async () => ({ id: 'program', command: await executable(ctx), args: [], cwd: ctx.dir }) };
}

async function debug(ctx) {
	return { before: await build(ctx), config: async () => lldb(ctx, await executable(ctx)) };
}

module.exports = { debugger: 'lldb', build, run, debug };
