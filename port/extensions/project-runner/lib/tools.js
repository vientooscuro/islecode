'use strict';

const { execFile } = require('node:child_process');
const { delimiter, isAbsolute, join, resolve } = require('node:path');
const { failure, cancelled } = require('./errors');

const missing = name => failure(`Cannot find ${name}. Install it and check that it is on PATH.`);

/** The file a command runs, so that a missing tool is named before a terminal opens. */
async function which(fs, command, cwd, { env = process.env, platform = process.platform } = {}) {
	const extensions = platform === 'win32' ? ['', ...(env.PATHEXT || '.EXE;.CMD;.BAT').split(';')] : [''];
	const bases = /[\\/]/.test(command)
		? [isAbsolute(command) ? command : resolve(cwd, command)]
		: (env.PATH || env.Path || '').split(delimiter).filter(Boolean).map(dir => join(dir, command));
	for (const base of bases) {
		for (const extension of extensions) {
			const info = await fs.stat(base + extension.toLowerCase());
			if (info?.isFile() && (platform === 'win32' || info.mode & 0o111)) return base + extension.toLowerCase();
		}
	}
	throw missing(command);
}

/** The output of a query to a tool, such as the list of a package's executables. */
function capture(command, args, cwd, signal) {
	return new Promise((done, fail) => {
		execFile(command, args, { cwd, signal, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (!error) return done(stdout);
			if (signal?.aborted) return fail(cancelled());
			fail(error.code === 'ENOENT' ? missing(command) : failure(`${command} failed: ${(stderr || error.message).trim().slice(-2000)}`));
		});
	});
}

module.exports = { which, capture };
