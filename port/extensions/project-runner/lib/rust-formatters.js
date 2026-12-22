'use strict';

const { isAbsolute, join } = require('node:path');

// port/debug-plugins/rust.js, which is not part of this extension: rust-lldb's own command files.
async function formatters(ctx) {
	let sysroot;
	try {
		sysroot = (await ctx.capture('rustc', ['--print', 'sysroot'])).replace(/\r?\n$/, '');
	} catch {
		return {};
	}
	// LLDB interpolates backtick expressions.
	if (!isAbsolute(sysroot) || /[\x00-\x1f\x7f`]/.test(sysroot)) return {};
	const dir = join(sysroot, 'lib', 'rustlib', 'etc');
	const file = async name => (await ctx.fs.stat(join(dir, name)))?.isFile() ? '"' + join(dir, name).replace(/["\\]/g, '\\$&') + '"' : undefined;
	const lookup = await file('lldb_lookup.py');
	if (!lookup) return {};
	const commands = await file('lldb_commands');
	return { initCommands: ['command script import ' + lookup, ...commands ? ['command source -s 1 ' + commands] : []] };
}

module.exports = { formatters };
