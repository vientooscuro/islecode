'use strict';
// cargo: the changed packages and the workspace members that depend on them.
const path = require('node:path');
const { dirOf, baseName, relative, join, owner, some } = require('./common');

const CONFIG = /(^|\/)(Cargo\.lock|rust-toolchain(\.toml)?|\.cargo\/config(\.toml)?)$/;

async function metadata(project, dir) {
	const out = await project.exec('cargo', ['metadata', '--format-version', '1', '--no-deps', '--offline'], { cwd: join(dir), env: { RUSTUP_AUTO_INSTALL: '0' } });
	const data = JSON.parse(out);
	const local = full => path.relative(project.realRoot, full).split(path.sep).join('/');
	return {
		root: local(data.workspace_root),
		packages: data.packages.map(pkg => ({ name: pkg.name, dir: local(path.dirname(pkg.manifest_path)), deps: pkg.dependencies.map(dep => dep.name) })),
	};
}

/** The filter when only a test module of a package changed, else undefined. */
function onlyTest(file, pkg) {
	const inner = relative(pkg.dir, file);
	const integration = /^tests\/([^/]+)\.rs$/.exec(inner);
	if (integration) {
		return ['--test', integration[1]];
	}
	const unit = /^src\/(.+)\.rs$/.exec(inner);
	if (unit && /(^|[/_])tests?$/.test(unit[1])) {
		return [`${unit[1].split('/').join('::')}::`];
	}
	return undefined;
}

async function select(project) {
	const manifests = new Set([...project.files].filter(file => baseName(file) === 'Cargo.toml').map(dirOf));
	const relevant = project.changed.filter(file => owner(manifests, file.path) !== undefined && !/\.(md|txt)$/i.test(file.path) && (/\.rs$|(^|\/)Cargo\.toml$/.test(file.path) || CONFIG.test(file.path) || owner(manifests, file.path) !== ''));
	const rust = relevant.filter(file => /\.rs$|Cargo\.|rust-toolchain|\.cargo\//.test(file.path) || owner(manifests, file.path) !== '');
	const steps = [];
	const covered = [];
	const uncovered = [];
	const done = new Set();
	const workspaces = [];
	// Outermost first: a member belongs to the workspace already read.
	for (const dir of [...manifests].sort((a, b) => a.length - b.length)) {
		if (done.has(dir) || !rust.some(file => owner(manifests, file.path) === dir || CONFIG.test(file.path))) {
			continue;
		}
		let data;
		try {
			data = await metadata(project, dir);
		} catch (error) {
			uncovered.push(`cargo metadata failed for ${dir || 'the root'}: ${String(error.stderr || error.message).trim().split('\n')[0].slice(0, 200)}`);
			continue;
		}
		data.packages.forEach(pkg => done.add(pkg.dir));
		done.add(data.root);
		workspaces.push(data);
	}
	for (const workspace of workspaces) {
		const dirs = new Map(workspace.packages.map(pkg => [pkg.dir, pkg]));
		const affected = new Map();
		const changed = [];
		let whole;
		for (const { path: file } of rust) {
			const pkg = dirs.get(owner(new Set(dirs.keys()), file));
			if (CONFIG.test(file) || file === join(workspace.root, 'Cargo.toml')) {
				whole = `${file} changed`;
			} else if (pkg) {
				affected.set(pkg.name, `${file} changed`);
				changed.push({ file, pkg });
			} else {
				continue;
			}
			covered.push(file);
		}
		if (whole) {
			steps.push({ tool: 'cargo', cwd: workspace.root, argv: ['cargo', 'test', '--workspace'], matcher: '$affected-rust', whole: true, reasons: [whole] });
			continue;
		}
		if (!affected.size) {
			continue;
		}
		const filter = changed.length === 1 && onlyTest(changed[0].file, changed[0].pkg);
		if (filter) {
			steps.push({ tool: 'cargo', cwd: workspace.root, argv: ['cargo', 'test', '--package', changed[0].pkg.name, ...filter], matcher: '$affected-rust', reasons: [`only the test module ${changed[0].file} changed`] });
			continue;
		}
		const queue = [...affected.keys()];
		for (let i = 0; i < queue.length; i++) {
			for (const pkg of workspace.packages) {
				if (!affected.has(pkg.name) && pkg.deps.includes(queue[i])) {
					affected.set(pkg.name, `${pkg.name} depends on ${queue[i]}`);
					queue.push(pkg.name);
				}
			}
		}
		steps.push({ tool: 'cargo', cwd: workspace.root, argv: ['cargo', 'test', ...queue.sort().flatMap(name => ['--package', name])], matcher: '$affected-rust', reasons: some([...affected.values()]) });
	}
	return { steps, covered, uncovered };
}

module.exports = { select };
