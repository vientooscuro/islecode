'use strict';

const { stat } = require('node:fs/promises');
const { isAbsolute, join } = require('node:path');

async function file(path) {
	return stat(path).then(info => info.isFile(), () => false);
}

// Follow rust/src/etc/rust-lldb. Older toolchains register summaries via a second command file.
async function withFormatters(config, root, run) {
	if (config.rustFormatters === false || config.noDebug) return config;
	let sysroot;
	try {
		sysroot = (await run(config.compiler || 'rustc', ['--print', 'sysroot'], root)).replace(/\r?\n$/, '');
	} catch {
		// A prebuilt executable may be debugged without a local compiler.
		return config;
	}
	// LLDB interpolates backtick expressions. Never turn compiler diagnostics into commands.
	if (!isAbsolute(sysroot) || /[\x00-\x1f\x7f`]/.test(sysroot)) return config;
	const dir = join(sysroot, 'lib', 'rustlib', 'etc');
	const lookup = join(dir, 'lldb_lookup.py');
	const commands = join(dir, 'lldb_commands');
	if (!await file(lookup)) return config;
	const quote = path => '"' + path.replace(/["\\]/g, '\\$&') + '"';
	const initCommands = ['command script import ' + quote(lookup)];
	if (await file(commands)) initCommands.push('command source -s 1 ' + quote(commands));
	const user = config.initCommands ?? [];
	return { ...config, initCommands: [...initCommands.filter(command => !user.includes(command)), ...user] };
}

module.exports = { withFormatters };
