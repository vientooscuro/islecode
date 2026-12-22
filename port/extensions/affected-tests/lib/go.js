'use strict';
// go: the changed packages and those that import them, from `go list`.
const path = require('node:path');
const { dirOf, baseName, under, owner, dirsWith, some } = require('./common');

const CONFIG = /^(go\.(mod|sum|work|work\.sum))$/;
// Planning must not download a toolchain or modules.
const ENV = { GOTOOLCHAIN: 'local', GOPROXY: 'off', GOFLAGS: '-mod=readonly' };

/** `go list -json` prints objects one after another. */
const objects = out => (out.trim() ? JSON.parse(`[${out.trim().replace(/^}\n\{/gm, '},\n{')}]`) : []);

async function select(project) {
	const modules = dirsWith(project.files, name => name === 'go.mod');
	const relevant = project.changed.filter(file => owner(modules, file.path) !== undefined && (file.path.endsWith('.go') || CONFIG.test(baseName(file.path)) || /(^|\/)testdata\//.test(file.path)));
	const steps = [];
	const covered = [];
	const uncovered = [];
	for (const root of modules) {
		const mine = relevant.filter(file => owner(modules, file.path) === root);
		if (!mine.length) {
			continue;
		}
		const config = mine.find(file => CONFIG.test(baseName(file.path)));
		if (config) {
			steps.push({ tool: 'go', cwd: root, argv: ['go', 'test', './...'], matcher: '$go', whole: true, reasons: [`${config.path} changed`] });
			covered.push(...mine.map(file => file.path));
			continue;
		}
		let packages;
		try {
			packages = objects(await project.exec('go', ['list', '-e', '-json=ImportPath,Dir,Imports,TestImports,XTestImports,Module', './...'], { cwd: root, env: ENV }));
		} catch (error) {
			uncovered.push(`go list failed for ${root || 'the root'}: ${String(error.stderr || error.message).trim().split('\n')[0].slice(0, 200)}`);
			continue;
		}
		const local = full => path.relative(project.realRoot, full).split(path.sep).join('/');
		const module = packages.find(pkg => pkg.Module)?.Module.Path ?? '';
		const byDir = new Map(packages.map(pkg => [local(pkg.Dir), pkg]));
		const affected = new Map();
		for (const { path: file } of mine) {
			const testdata = file.search(/(^|\/)testdata\//);
			const dir = testdata < 0 ? dirOf(file) : file.slice(0, testdata);
			const inner = path.posix.relative(root, dir);
			// A deleted package is not listed any more; its importers still name it.
			affected.set(byDir.get(dir)?.ImportPath ?? path.posix.join(module, inner), `${file} changed`);
			covered.push(file);
		}
		const imports = (list, name) => (list ?? []).includes(name);
		const tested = new Map();
		const queue = [...affected.keys()];
		for (let i = 0; i < queue.length; i++) {
			const name = queue[i];
			for (const pkg of packages) {
				if (!affected.has(pkg.ImportPath) && imports(pkg.Imports, name)) {
					affected.set(pkg.ImportPath, `${pkg.ImportPath} imports ${name}`);
					queue.push(pkg.ImportPath);
				} else if (imports(pkg.TestImports, name) || imports(pkg.XTestImports, name)) {
					// Only its tests use it: nothing that imports this package is affected through them.
					tested.set(pkg.ImportPath, `the tests of ${pkg.ImportPath} import ${name}`);
				}
			}
		}
		const all = new Map([...tested, ...affected]);
		const present = packages.filter(pkg => all.has(pkg.ImportPath) && under(root, `${local(pkg.Dir)}/`));
		if (present.length) {
			const args = present.map(pkg => `./${path.posix.relative(root, local(pkg.Dir))}`).sort();
			steps.push({ tool: 'go', cwd: root, argv: ['go', 'test', ...args], matcher: '$go', reasons: some(present.map(pkg => all.get(pkg.ImportPath))) });
		}
	}
	return { steps, covered, uncovered };
}

module.exports = { select };
