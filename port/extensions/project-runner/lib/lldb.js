'use strict';

/** The launch of a native executable. On macOS the adapter is Xcode's own, as xcode/debug-provider.js does. */
async function lldb(ctx, program, extra = {}) {
	const config = { program, args: [], cwd: ctx.dir, ...extra };
	if (ctx.platform === 'darwin') {
		const adapter = await ctx.capture('/usr/bin/xcrun', ['-f', 'lldb-dap']).then(out => out.trim(), () => '');
		if (adapter) config.debugAdapterExecutable = adapter;
	}
	return config;
}

module.exports = { lldb };
