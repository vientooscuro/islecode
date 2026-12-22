'use strict';

const { join } = require('node:path');
const { failure, EDIT_SCHEME } = require('../errors');
const { inside } = require('../projects');

async function interpreter(ctx) {
	const win = ctx.platform === 'win32';
	const local = join(ctx.dir, '.venv', win ? 'Scripts/python.exe' : 'bin/python');
	return await ctx.fs.stat(local) ? local : win ? 'python' : 'python3';
}

async function build(ctx) {
	if (!ctx.files.includes('pyproject.toml') || !/^\[build-system\]/m.test(await ctx.fs.read(join(ctx.dir, 'pyproject.toml')))) return [];
	return await ctx.fs.stat(join(ctx.dir, 'uv.lock'))
		? [{ command: 'uv', args: ['build'], cwd: ctx.dir }]
		: [{ command: await interpreter(ctx), args: ['-m', 'build'], cwd: ctx.dir }];
}

/** The script to start, and its arguments. */
function entry(ctx) {
	if (ctx.files.includes('manage.py')) return ['manage.py', 'runserver'];
	const known = ['main.py', '__main__.py'].find(name => ctx.files.includes(name));
	if (known) return [known];
	if (ctx.file?.endsWith('.py') && inside(ctx.dir, ctx.file)) return [ctx.file];
	throw failure(`${ctx.name} has no main.py, __main__.py or manage.py. Open the script to run.`, ...EDIT_SCHEME);
}

// The sources run as they are: a distribution is what Build makes, not what starts.
async function run(ctx) {
	const args = entry(ctx);
	return { before: [], program: async () => ({ command: await interpreter(ctx), args, cwd: ctx.dir }) };
}

async function debug(ctx) {
	const [script, ...args] = entry(ctx);
	return {
		before: [],
		async config() {
			const python = await interpreter(ctx);
			return {
				program: script === ctx.file ? script : join(ctx.dir, script), args, cwd: ctx.dir, console: 'integratedTerminal', python,
				...args.length && { django: true },
			};
		},
	};
}

module.exports = { debugger: 'python', build, run, debug };
