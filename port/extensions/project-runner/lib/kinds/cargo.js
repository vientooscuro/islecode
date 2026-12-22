'use strict';

const { join, resolve } = require('node:path');
const { failure, EDIT_SCHEME } = require('../errors');
const { lldb } = require('../lldb');

const step = args => ({ command: 'cargo', args, matcher: '$rustc' });
const build = async ctx => [{ ...step(['build']), cwd: ctx.dir }];
const none = ctx => failure(`${ctx.name} builds no executable.`, ...EDIT_SCHEME);

/** Which of several binaries: the package's `default-run`, else asked. */
async function choose(ctx, items) {
	if (!items.length) throw none(ctx);
	const metadata = JSON.parse(await ctx.capture('cargo', ['metadata', '--no-deps', '--format-version', '1']));
	const manifest = join(ctx.dir, 'Cargo.toml');
	const own = metadata.packages.find(item => resolve(item.manifest_path) === manifest)
		?? (metadata.packages.length === 1 ? metadata.packages[0] : undefined);
	return items.find(item => own?.default_run && item.label === own.default_run && item.package === own.name)
		?? ctx.pick('binary', items, 'Select Rust Executable');
}

async function run(ctx) {
	return {
		before: await build(ctx),
		async program() {
			const metadata = JSON.parse(await ctx.capture('cargo', ['metadata', '--no-deps', '--format-version', '1']));
			// A member folder of a workspace runs its own binaries only.
			const here = metadata.packages.filter(item => resolve(item.manifest_path) === join(ctx.dir, 'Cargo.toml'));
			const items = (here.length ? here : metadata.packages).flatMap(item => item.targets
				.filter(target => target.kind.includes('bin'))
				.map(target => ({ label: target.name, description: item.name, package: item.name })));
			const chosen = await choose(ctx, items);
			return { ...step(['run', '--package', chosen.package, '--bin', chosen.label]), cwd: ctx.dir };
		},
	};
}

async function debug(ctx) {
	return {
		before: await build(ctx),
		async config() {
			// The build is done: this only lists what it wrote.
			const output = await ctx.capture('cargo', ['build', '--message-format=json']);
			const items = new Map();
			for (const line of output.split('\n')) {
				if (!line.startsWith('{')) continue;
				const { reason, target, executable, profile, manifest_path: manifest, package_id: id } = JSON.parse(line);
				if (reason !== 'compiler-artifact' || !executable || profile?.test || !target.kind.includes('bin')) continue;
				const own = manifest && resolve(manifest) === join(ctx.dir, 'Cargo.toml');
				items.set(executable, { label: target.name, description: executable, program: resolve(ctx.dir, executable), own, id });
			}
			let found = [...items.values()];
			if (found.some(item => item.own)) found = found.filter(item => item.own);
			// `package_id` ends in `#name@version` or, when the folder has the package's name, `name#version`.
			for (const item of found) item.package = item.id?.match(/#([^#@]+)@/)?.[1] ?? item.id?.match(/([^/]+)#[^#@]+$/)?.[1];
			const chosen = await choose(ctx, found);
			return lldb(ctx, chosen.program, await require('../rust-formatters').formatters(ctx));
		},
	};
}

module.exports = { debugger: 'lldb', build, run, debug };
