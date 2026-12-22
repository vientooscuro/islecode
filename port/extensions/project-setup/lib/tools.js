'use strict';
// Findings about tool versions: missing, the wrong one, and files that disagree.
const { readText, isFile } = require('./files');
const { satisfies, overlaps, parts, pad } = require('./versions');

const LABELS = { node: 'Node', npm: 'npm', pnpm: 'pnpm', yarn: 'Yarn', bun: 'Bun', python: 'Python', ruby: 'Ruby', go: 'Go', rust: 'Rust', java: 'Java', dotnet: '.NET SDK', xcode: 'Xcode', docker: 'Docker' };
const IMPLIED = [['package.json', 'node'], ['Cargo.toml', 'rust'], ['go.mod', 'go'], ['pyproject.toml', 'python'], ['requirements.txt', 'python'], ['Gemfile', 'ruby']];
const LOCKS = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun']];
const SAFE = /^[\w.\/-]+$/;
const NATIVE = { '.nvmrc': ['nvm', 'fnm'], '.python-version': ['pyenv'], '.ruby-version': ['rbenv'] };

// The command that switches to or installs the declared version with a manager this machine has.
function fix(tool, declaration, managers) {
	const version = declaration.version;
	const wanted = version && /^\d[\w.-]*$/.test(version) ? version : undefined;
	const has = name => managers.find(manager => manager.name === name);
	const installed = manager => !!declaration.intervals && manager.versions.some(given => satisfies(pad(given), declaration.intervals));
	if ((declaration.file === 'mise.toml' || declaration.file === '.mise.toml' || declaration.file === '.tool-versions') && has('mise')) {
		return 'mise install';
	}
	if (declaration.file === '.tool-versions' && has('asdf')) {
		return 'asdf install';
	}
	if (!wanted) {
		return undefined;
	}
	const native = manager => !!NATIVE[declaration.file]?.includes(manager.name);
	const order = [...managers].sort((a, b) => native(b) - native(a) || installed(b) - installed(a));
	for (const manager of order) {
		const have = installed(manager);
		switch (manager.name) {
			case 'nvm':
			case 'fnm': return `${manager.name} ${have ? 'use' : 'install'} ${wanted}`;
			case 'volta': return `volta install node@${wanted}`;
			case 'mise': return `mise shell ${tool}@${wanted}`;
			case 'pyenv': return have ? `pyenv local ${wanted}` : `pyenv install ${wanted}`;
			case 'rbenv': return have ? `rbenv local ${wanted}` : `rbenv install ${wanted}`;
		}
	}
	return undefined;
}

const action = (command, declaration) => command && SAFE.test(command.replaceAll(' ', '').replaceAll('@', ''))
	? { kind: 'terminal', command }
	: declaration?.file ? { kind: 'open', file: declaration.file, line: declaration.line } : undefined;

const finding = (tool, kind, severity, title, declaration, command, extra) => ({
	id: `tool:${tool}:${kind}:${extra ?? declaration?.spec ?? ''}`,
	rank: kind === 'conflict' ? 75 : severity === 'error' ? 10 : 12,
	severity, title,
	detail: declaration?.file ?? '',
	file: declaration?.file, line: declaration?.line,
	action: action(command, declaration),
});

function conflicts(tool, declarations) {
	const known = declarations.filter(declaration => declaration.intervals && !declaration.manager);
	const bad = known.filter(a => known.some(b => a.file !== b.file && !overlaps(a.intervals, b.intervals)));
	if (!bad.length) {
		return [];
	}
	return [{
		id: `tool:${tool}:conflict:${bad.map(d => `${d.file}=${d.spec}`).join(',')}`,
		rank: 75, severity: 'warning',
		title: `${LABELS[tool] ?? tool} versions disagree`,
		detail: bad.map(d => `${d.file} says ${d.spec}`).join(', '),
		items: bad.map(d => ({ label: `${d.file} says ${d.spec}`, file: d.file, line: d.line })),
		action: { kind: 'open', file: bad[0].file, line: bad[0].line },
	}];
}

async function rustFindings(declaration, root, toolchain, trusted, signal) {
	if (!declaration) {
		return [];
	}
	const channel = declaration.spec;
	if (!trusted) {
		return [];
	}
	const toolchains = await toolchain.listed('rustup', ['toolchain', 'list'], root, signal);
	if (!toolchains) {
		return undefined;
	}
	const installed = toolchains.some(line => {
		const name = line.split(/\s/)[0];
		return name === channel || name.startsWith(`${channel}-`) || /^\d+\.\d+$/.test(channel) && name.startsWith(`${channel}.`);
	});
	return installed ? [] : [finding('rust', 'missing', 'warning', `Rust ${channel} is not installed`, declaration, `rustup toolchain install ${channel}`)];
}

async function oneTool(tool, declarations, { root, toolchain, trusted, signal }) {
	// Container images say what the image runs, not what this machine needs.
	const wanted = declarations.filter(declaration => declaration.source !== 'container');
	const label = LABELS[tool] ?? tool;
	const pin = wanted.find(d => d.source === 'pin' && d.intervals) ?? wanted.find(d => d.intervals) ?? wanted[0];
	if (tool === 'xcode' && toolchain.platform !== 'darwin') {
		return [];
	}
	// uv downloads the Python the project asks for.
	if (tool === 'python' && await isFile(root, 'uv.lock') && await toolchain.locate('uv', root)) {
		return [];
	}
	if (tool === 'rust') {
		const result = await rustFindings(wanted[0]?.file.startsWith('rust-toolchain') ? wanted[0] : undefined, root, toolchain, trusted, signal);
		if (result && (result.length || await toolchain.locate('rust', root))) {
			return result;
		}
	}
	const at = await toolchain.locate(tool, root);
	const corepack = async () => (await toolchain.locate('node', root)) && wanted.some(d => d.manager);
	if (!at) {
		const managers = await toolchain.managers(tool, root);
		const command = pin?.intervals ? fix(tool, pin, managers) : undefined;
		const missing = finding(tool, 'missing', 'error', `${label} is not on the PATH`, pin, command);
		missing.detail = pin?.spec && pin.intervals ? `${pin.file} asks for ${pin.spec}` : `${pin?.file} needs it`;
		return [missing];
	}
	// Corepack runs whatever `packageManager` names, fetching it when needed.
	if (at.corepack && await corepack()) {
		return [];
	}
	if (!trusted) {
		return [];
	}
	if (tool === 'dotnet') {
		const sdks = await toolchain.listed('dotnet', ['--list-sdks'], root, signal);
		const versions = (sdks ?? []).map(line => parts(line)).filter(Boolean).map(pad);
		return wanted.filter(d => d.intervals && sdks && !versions.some(v => satisfies(v, d.intervals)))
			.map(d => finding(tool, 'version', 'error', `No installed .NET SDK satisfies ${d.spec}`, d));
	}
	// Nothing to compare with: its presence is enough.
	if (!wanted.some(d => d.intervals)) {
		return [];
	}
	const probe = await toolchain.probe(tool, root, signal);
	if (!probe?.version) {
		const command = fix(tool, pin, await toolchain.managers(tool, root));
		const broken = finding(tool, 'broken', 'error', `${label} does not run here`, pin, command);
		broken.detail = probe?.error ?? 'not found';
		return [broken];
	}
	const failing = wanted.filter(d => d.intervals && !satisfies(probe.version, d.intervals));
	if (!failing.length) {
		return [];
	}
	const first = failing.find(d => d.source === 'pin') ?? failing[0];
	const managers = await toolchain.managers(tool, root);
	// A shell hook switches nvm and fnm when it enters the folder.
	if (tool === 'node' && first.file === '.nvmrc' && managers.some(m => (m.name === 'nvm' || m.name === 'fnm') && m.versions.some(v => satisfies(pad(v), first.intervals))) && await toolchain.switchesOnCd()) {
		return [];
	}
	const version = probe.version.join('.');
	if (tool === 'go') {
		const older = finding(tool, 'version', 'warning', `Go ${version}, go.mod wants ${first.spec}`, first);
		older.detail = 'Go downloads the newer toolchain on the next build';
		return [older];
	}
	const severity = failing.some(d => d.source === 'pin') ? 'error' : 'warning';
	const asks = failing.map(d => `${d.file} asks for ${d.spec}`);
	const result = finding(tool, 'version', severity, `${label} ${version}, ${first.file} wants ${first.spec}`, first, fix(tool, first, managers), `${version}:${asks.join(',')}`);
	result.detail = [`${version} would run`, asks.join(', '), probe.manager ? `from ${probe.manager}` : ''].filter(Boolean).join(' · ');
	return [result];
}

async function toolFindings(declarations, context) {
	const { root } = context;
	const byTool = new Map();
	for (const declaration of declarations) {
		byTool.set(declaration.tool, [...byTool.get(declaration.tool) ?? [], declaration]);
	}
	for (const [file, tool] of IMPLIED) {
		if (await isFile(root, file)) {
			const list = byTool.get(tool) ?? [];
			if (!list.some(d => d.source !== 'container')) {
				byTool.set(tool, [...list, { tool, file, line: 1, source: 'implied' }]);
			}
		}
	}
	// A lockfile or `packageManager` needs its package manager.
	if (byTool.has('node') && await readText(root, 'package.json') !== undefined) {
		for (const [file, tool] of LOCKS) {
			if (!byTool.has(tool) && await isFile(root, file)) {
				byTool.set(tool, [{ tool, file, line: 1, source: 'implied' }]);
			}
		}
	}
	const results = await Promise.all([...byTool].map(async ([tool, list]) => [
		...await oneTool(tool, list, context),
		...conflicts(tool, list),
	]));
	return results.flat();
}

module.exports = { toolFindings, fix };
