'use strict';
// The tool versions a repository declares, each with the file and line that says so. Only declared facts: no README.
const { readText, readJson, names, lineOf } = require('./files');
const { parseRange } = require('./versions');

const TOOL_NAMES = { node: 'node', nodejs: 'node', npm: 'npm', pnpm: 'pnpm', yarn: 'yarn', bun: 'bun', python: 'python', ruby: 'ruby', go: 'go', golang: 'go', rust: 'rust', java: 'java', dotnet: 'dotnet', 'dotnet-core': 'dotnet' };
const NODE_LTS = { gallium: '16', hydrogen: '18', iron: '20', jod: '22', krypton: '24' };
const IMAGES = { node: 'node', python: 'python', ruby: 'ruby', golang: 'go', rust: 'rust' };

// `temurin-21.0.1`, `openjdk64-17`, `1.8`, `ruby-3.2.2`, `python-3.12`, `v20`, `lts/iron`.
function normalize(tool, raw) {
	let value = raw.trim();
	if (tool === 'node' && value.startsWith('lts/')) {
		return NODE_LTS[value.slice(4).toLowerCase()];
	}
	if (tool === 'java') {
		value = /(?:^|-)(\d[\d._]*)$/.exec(value)?.[1] ?? value;
		value = value.replace(/^1\.(\d+).*$/, '$1');
	} else if (tool === 'ruby' || tool === 'python') {
		value = value.replace(/^(?:ruby-|python-|cpython-)/, '');
	}
	return value;
}

function declaration(tool, raw, file, line, source = 'pin') {
	const spec = normalize(tool, raw);
	const intervals = spec === undefined ? undefined : parseRange(spec);
	return { tool, spec: raw.trim().slice(0, 80), version: spec, intervals, file, line, source };
}

// The first line that is not blank or a comment.
function firstValue(text) {
	const lines = text.split('\n');
	const index = lines.findIndex(line => line.trim() && !line.trim().startsWith('#'));
	return index < 0 ? undefined : { value: lines[index].split('#')[0].trim().split(/\s+/)[0], line: index + 1 };
}

const SINGLE = [['.nvmrc', 'node'], ['.node-version', 'node'], ['.python-version', 'python'], ['.ruby-version', 'ruby'], ['.java-version', 'java'], ['.xcode-version', 'xcode']];

function toolVersions(text, out) {
	text.split('\n').forEach((line, index) => {
		const [name, version] = line.split('#')[0].trim().split(/\s+/);
		if (Object.hasOwn(TOOL_NAMES, name) && version) {
			out.push(declaration(TOOL_NAMES[name], version, '.tool-versions', index + 1));
		}
	});
}

// Only the `[tools]` table: `node = "20"`, `node = ["20", "18"]`, `node = { version = "20" }`.
function miseTools(text, file, out) {
	let tools = false;
	text.split('\n').forEach((line, index) => {
		const trimmed = line.trim();
		if (trimmed.startsWith('[')) {
			tools = trimmed === '[tools]';
			return;
		}
		const match = tools && /^["']?([\w-]+)["']?\s*=\s*(.*)$/.exec(trimmed);
		const version = match && /["']([^"']*)["']/.exec(match[2])?.[1];
		if (version && Object.hasOwn(TOOL_NAMES, match[1])) {
			out.push(declaration(TOOL_NAMES[match[1]], version, file, index + 1));
		}
	});
}

// dotnet's rollForward as the interval of SDKs that satisfy global.json.
function sdkRange(version, rollForward = 'latestPatch') {
	const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
	if (!match) {
		return undefined;
	}
	const [major, minor, patch] = match.slice(1).map(Number);
	const low = [major, minor, patch];
	const high = {
		disable: [major, minor, patch + 1],
		patch: [major, minor, (Math.floor(patch / 100) + 1) * 100],
		latestPatch: [major, minor, (Math.floor(patch / 100) + 1) * 100],
		feature: [major, minor + 1, 0],
		latestFeature: [major, minor + 1, 0],
		minor: [major + 1, 0, 0],
		latestMinor: [major + 1, 0, 0],
	}[rollForward] ?? null;
	return [[low, high]];
}

async function declared(root) {
	const out = [];
	const manifest = await readText(root, 'package.json');
	const packageJson = manifest === undefined ? undefined : await readJson(root, 'package.json');
	for (const [file, tool] of SINGLE) {
		const text = await readText(root, file, 4096);
		const found = text !== undefined && firstValue(text);
		if (found) {
			out.push(declaration(tool, found.value, file, found.line));
		}
	}
	if (packageJson) {
		for (const tool of ['node', 'npm', 'pnpm', 'yarn', 'bun']) {
			const range = packageJson.engines?.[tool];
			if (typeof range === 'string') {
				out.push(declaration(tool, range, 'package.json', lineOf(manifest, '"engines"'), 'range'));
			}
		}
		const manager = /^(npm|pnpm|yarn|bun)@(\d[\w.-]*)/.exec(typeof packageJson.packageManager === 'string' ? packageJson.packageManager : '');
		if (manager) {
			out.push({ ...declaration(manager[1], manager[2], 'package.json', lineOf(manifest, '"packageManager"')), manager: true });
		}
	}
	const versions = await readText(root, '.tool-versions', 16 * 1024);
	if (versions !== undefined) {
		toolVersions(versions, out);
	}
	for (const file of ['mise.toml', '.mise.toml']) {
		const text = await readText(root, file, 64 * 1024);
		if (text !== undefined) {
			miseTools(text, file, out);
		}
	}
	const pyproject = await readText(root, 'pyproject.toml');
	const requires = pyproject && /^[ \t]*requires-python[ \t]*=[ \t]*["']([^"'\n]*)["']/m.exec(pyproject);
	if (requires) {
		out.push(declaration('python', requires[1], 'pyproject.toml', lineOf(pyproject, requires[0]), 'range'));
	}
	for (const file of ['rust-toolchain.toml', 'rust-toolchain']) {
		const text = await readText(root, file, 16 * 1024);
		if (text === undefined) {
			continue;
		}
		const channel = /^[ \t]*channel[ \t]*=[ \t]*["']([^"'\n]*)["']/m.exec(text)?.[1] ?? (file === 'rust-toolchain' ? firstValue(text)?.value : undefined);
		if (channel && /^[\w.-]+$/.test(channel)) {
			const numeric = /^\d/.test(channel);
			out.push({ tool: 'rust', spec: channel, version: channel, intervals: numeric ? parseRange(channel) : undefined, file, line: lineOf(text, channel), source: 'pin' });
		}
		break;
	}
	const goMod = await readText(root, 'go.mod');
	const goVersion = goMod && /^go[ \t]+(\d+(?:\.\d+){1,2})/m.exec(goMod);
	if (goVersion) {
		out.push({ ...declaration('go', `>=${goVersion[1]}`, 'go.mod', lineOf(goMod, goVersion[0]), 'range'), spec: goVersion[1] });
	}
	const gemfile = await readText(root, 'Gemfile');
	const ruby = gemfile && /^[ \t]*ruby[ \t(]+["']([^"'\n]+)["'](?:[ \t]*,[ \t]*["']([^"'\n]+)["'])?/m.exec(gemfile);
	if (ruby) {
		out.push(declaration('ruby', ruby[2] ? `${ruby[1]}, ${ruby[2]}` : ruby[1], 'Gemfile', lineOf(gemfile, ruby[0]), 'range'));
	}
	const global = await readJson(root, 'global.json', 16 * 1024);
	if (typeof global?.sdk?.version === 'string') {
		const version = global.sdk.version.slice(0, 40);
		out.push({ tool: 'dotnet', spec: version, version, intervals: sdkRange(version, global.sdk.rollForward), file: 'global.json', line: 1, source: 'pin' });
	}
	for (const file of (await names(root)).filter(name => name === 'Dockerfile' || name.startsWith('Dockerfile.') || name.endsWith('.Dockerfile')).slice(0, 5)) {
		const text = await readText(root, file, 64 * 1024);
		(text ?? '').split('\n').forEach((line, index) => {
			const match = /^FROM[ \t]+(?:--platform=\S+[ \t]+)?(?:docker\.io\/library\/)?(node|python|ruby|golang|rust):(\d+(?:\.\d+){0,2})(?![\d.])/i.exec(line);
			if (match) {
				out.push(declaration(IMAGES[match[1].toLowerCase()], match[2], file, index + 1, 'container'));
			}
		});
	}
	return out;
}

module.exports = { declared, sdkRange };
