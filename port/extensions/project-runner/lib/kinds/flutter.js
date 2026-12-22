'use strict';

const { join } = require('node:path');

const HOSTS = { darwin: 'macos', linux: 'linux', win32: 'windows' };

const step = (ctx, args) => ({ command: 'flutter', args, cwd: ctx.dir });

/** The host's desktop app when the project has one, else what it does have. */
async function build(ctx) {
	for (const [folder, target] of [[HOSTS[ctx.platform], HOSTS[ctx.platform]], ['android', 'apk'], ['web', 'web']]) {
		if (folder && await ctx.fs.stat(join(ctx.dir, folder))) return [step(ctx, ['build', target, '--debug'])];
	}
	return [step(ctx, ['build', 'bundle'])];
}

// `flutter run` and the Dart debugger build for the device they pick: a build before them would be a second one.
async function run(ctx) {
	return { before: [], program: async () => step(ctx, ['run']) };
}

async function debug(ctx) {
	return { before: [], config: async () => ({ program: join(ctx.dir, 'lib', 'main.dart'), cwd: ctx.dir }) };
}

module.exports = { debugger: 'dart', build, run, debug };
