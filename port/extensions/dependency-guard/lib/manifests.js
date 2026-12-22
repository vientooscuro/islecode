'use strict';
// Direct dependencies of each manifest format: name, the written requirement, where it comes from and its line.
const path = require('path');
const { parseToml } = require('./toml');

const MANIFESTS = [
	[/^package\.json$/, 'npm'],
	[/^Cargo\.toml$/, 'cargo'],
	[/^pyproject\.toml$/, 'python'],
	[/^(requirements[\w.-]*|[\w.-]*[-_]requirements)\.txt$/, 'requirements'],
	[/^go\.mod$/, 'go'],
	[/^Package\.swift$/, 'swift'],
	[/^Gemfile$/, 'ruby'],
	[/^composer\.json$/, 'php'],
];

const manifestKind = file => MANIFESTS.find(([pattern]) => pattern.test(path.posix.basename(file)))?.[1];
const ecosystemOf = kind => (kind === 'requirements' ? 'python' : kind);

/** Names from a repository are shown and put in URLs: no control, bidi or zero width characters, bounded length. */
const clean = text => String(text).slice(0, 2000).replace(/:\/\/[^/\s@]*@/g, '://').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '�').slice(0, 214);

const pythonName = name => name.toLowerCase().replace(/[-_.]+/g, '-');

function normalize(ecosystem, name) {
	if (ecosystem === 'python') {
		return pythonName(name);
	}
	if (ecosystem === 'php' || ecosystem === 'swift') {
		return name.toLowerCase();
	}
	return ecosystem === 'go' ? name.replace(/\/v\d+$/, '') : name;
}

const isUrl = spec => /^(https?|file):/i.test(spec);
const isGit = spec => /^(git(\+\w+)?:|git@|ssh:|github:|gitlab:|bitbucket:)/i.test(spec);

/** Finds the line that declares a name, so parsers that lose positions can still point at it. */
function lineFinder(text) {
	const lines = text.split('\n');
	return (pattern, from = 0) => {
		for (let i = from; i < lines.length; i++) {
			if (pattern.test(lines[i])) {
				return i;
			}
		}
		return from ? lineFinder(text)(pattern) : 0;
	};
}

const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function npmDep(name, spec) {
	let source = 'registry';
	let target = name;
	if (spec.startsWith('workspace:') || spec.startsWith('catalog:')) {
		source = 'workspace';
	} else if (/^(file|link|portal):/.test(spec) || /^\.{0,2}\//.test(spec)) {
		source = 'path';
	} else if (isGit(spec) || /^[\w.-]+\/[\w.-]+(#.*)?$/.test(spec)) {
		source = 'git';
	} else if (isUrl(spec)) {
		source = 'url';
	} else if (spec.startsWith('npm:')) {
		const rest = spec.slice(4);
		const cut = rest.indexOf('@', 1);
		target = cut < 0 ? rest : rest.slice(0, cut);
	}
	return { name: target, spec, source, alias: target === name ? undefined : name };
}

function packageJson(text) {
	const json = JSON.parse(text);
	const find = lineFinder(text);
	const out = [];
	for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
		const entries = json?.[section];
		if (!entries || typeof entries !== 'object') {
			continue;
		}
		const start = find(new RegExp(`"${section}"\\s*:`));
		for (const [name, spec] of Object.entries(entries)) {
			if (typeof spec === 'string') {
				out.push({ ...npmDep(name, spec), section, line: find(new RegExp(`"${escapeRegex(name)}"\\s*:`), start) });
			}
		}
	}
	return out;
}

function tomlLine(find, name) {
	const quoted = `["']?${escapeRegex(name)}["']?`;
	return find(new RegExp(`^\\s*(${quoted}\\s*(=|\\.\\w)|\\[[^\\]]*dependencies\\.${quoted}\\])`));
}

function cargoDep(key, value) {
	const table = typeof value === 'object' && value !== null ? value : { version: String(value) };
	const name = typeof table.package === 'string' ? table.package : key;
	const source = table.git ? 'git' : table.path ? 'path' : table.workspace ? 'inherit' : 'registry';
	return {
		name,
		alias: name === key ? undefined : key,
		spec: String(table.version ?? table.git ?? table.path ?? ''),
		source,
		url: table.git || undefined,
		path: table.path || undefined,
		registry: table.registry || undefined,
		pinnedRevision: Boolean(table.rev || table.tag),
	};
}

function cargoToml(text) {
	const toml = parseToml(text);
	const find = lineFinder(text);
	const out = [];
	const collect = (node, section) => {
		for (const [key, value] of Object.entries(node ?? {})) {
			out.push({ ...cargoDep(key, value), section, line: tomlLine(find, key) });
		}
	};
	for (const node of [toml, ...Object.values(toml.target ?? {})]) {
		for (const section of ['dependencies', 'dev-dependencies', 'build-dependencies']) {
			collect(node[section], section);
		}
	}
	collect(toml.workspace?.dependencies, 'workspace');
	return out;
}

/** A PEP 508 requirement, as in requirements files and `project.dependencies`. */
function pep508(line) {
	const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*(.*)$/.exec(line);
	if (!match) {
		return undefined;
	}
	const [, name, , tail] = match;
	const rest = tail.split(';')[0].replace(/\s--hash\S+/g, '').trim();
	if (rest.startsWith('@')) {
		const url = rest.slice(1).trim();
		return { name, spec: url, url, source: /^git\+/.test(url) ? 'git' : /^file:/.test(url) ? 'path' : 'url' };
	}
	return /^($|[<>=!~(])/.test(rest) ? { name, spec: rest.replace(/[()\s]/g, ''), source: 'registry' } : undefined;
}

function requirements(text) {
	const out = [];
	text.split('\n').forEach((raw, line) => {
		let entry = raw.replace(/(^|\s)#.*$/, '').replace(/\\\s*$/, '').trim();
		entry = entry.replace(/^(-e|--editable)[\s=]+/, '');
		if (!entry || entry.startsWith('-')) {
			return;
		}
		if (/^(git\+|https?:|file:|\.{1,2}(\/|$)|\/)/.test(entry)) {
			const egg = /[#&]egg=([\w.-]+)/.exec(entry)?.[1];
			const source = entry.startsWith('git+') ? 'git' : /^https?:/.test(entry) ? 'url' : 'path';
			if (egg || source !== 'path') {
				out.push({ name: egg ?? entry.split(/[?#]/)[0].split('/').filter(Boolean).pop(), spec: entry, url: entry, source, line });
			}
			return;
		}
		const dep = pep508(entry);
		if (dep) {
			out.push({ ...dep, line });
		}
	});
	return out;
}

function pyproject(text) {
	const toml = parseToml(text);
	const find = lineFinder(text);
	const out = [];
	const listed = (list, section) => {
		for (const item of Array.isArray(list) ? list : []) {
			const dep = typeof item === 'string' ? pep508(item) : undefined;
			if (dep) {
				out.push({ ...dep, section, line: find(new RegExp(`["']\\s*${escapeRegex(dep.name)}(?![\\w.-])`)) });
			}
		}
	};
	listed(toml.project?.dependencies, 'dependencies');
	Object.entries(toml.project?.['optional-dependencies'] ?? {}).forEach(([group, list]) => listed(list, group));
	Object.entries(toml['dependency-groups'] ?? {}).forEach(([group, list]) => listed(list, group));
	listed(toml['build-system']?.requires, 'build-system');

	const poetry = toml.tool?.poetry ?? {};
	const groups = [poetry.dependencies, poetry['dev-dependencies'], ...Object.values(poetry.group ?? {}).map(group => group.dependencies)];
	for (const group of groups) {
		for (const [name, value] of Object.entries(group ?? {})) {
			if (name === 'python') {
				continue;
			}
			const table = typeof value === 'string' ? { version: value } : (Array.isArray(value) ? value[0] : value) ?? {};
			const source = table.git ? 'git' : table.path ? 'path' : table.url ? 'url' : 'registry';
			out.push({
				name,
				spec: String(table.version ?? table.git ?? table.path ?? table.url ?? ''),
				source,
				url: table.git || table.url || undefined,
				path: table.path || undefined,
				registry: table.source || undefined,
				poetry: true,
				line: tomlLine(find, name),
			});
		}
	}
	// uv names the source of a dependency apart from the requirement itself.
	const sources = new Map(Object.entries(toml.tool?.uv?.sources ?? {}).map(([name, value]) => [pythonName(name), Array.isArray(value) ? value[0] : value]));
	for (const dep of out) {
		const source = sources.get(pythonName(dep.name));
		if (!source) {
			continue;
		}
		if (source.git) {
			Object.assign(dep, { source: 'git', url: source.git });
		} else if (source.url) {
			Object.assign(dep, { source: 'url', url: source.url });
		} else if (source.path) {
			Object.assign(dep, { source: 'path', path: source.path });
		} else if (source.workspace) {
			dep.source = 'workspace';
		} else if (source.index) {
			dep.registry = source.index;
		}
	}
	return out;
}

function goMod(text) {
	const out = [];
	const replaced = new Map();
	let block = '';
	text.split('\n').forEach((raw, line) => {
		const [code, comment = ''] = raw.split('//');
		let words = code.trim().split(/\s+/).filter(Boolean);
		if (!words.length) {
			return;
		}
		if (words[0] === ')') {
			block = '';
			return;
		}
		if (words[1] === '(') {
			block = words[0];
			return;
		}
		let verb = block;
		if (!verb) {
			[verb, ...words] = words;
		}
		if (verb === 'require' && words.length >= 2) {
			out.push({ name: words[0].replace(/"/g, ''), spec: words[1], source: 'registry', indirect: comment.trim().startsWith('indirect'), line });
		} else if (verb === 'replace') {
			const arrow = words.indexOf('=>');
			if (arrow > 0) {
				replaced.set(words[0], { target: words[arrow + 1] ?? '', version: words[arrow + 2] });
			}
		}
	});
	for (const dep of out) {
		const replace = replaced.get(dep.name);
		if (replace) {
			const local = /^(\.{1,2}(\/|$)|\/)/.test(replace.target);
			Object.assign(dep, local ? { source: 'path', path: replace.target } : { source: 'git', url: replace.target });
		}
	}
	return out;
}

/** The identity SwiftPM derives from a repository URL. */
const swiftIdentity = url => url.replace(/(?<![/\\])[/\\]+$/, '').split(/[/\\:]/).pop().replace(/\.git$/i, '').toLowerCase();

function packageSwift(text) {
	const out = [];
	// Comments are blanked so their offsets and lines stay.
	const code = text.replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, match => match.replace(/[^\n]/g, ' '));
	let counted = 0;
	let line = 0;
	let depth = 0;
	for (const match of code.matchAll(/\.package\s*\(/g)) {
		if (depth) {
			// The one before is never closed.
			break;
		}
		let end = match.index + match[0].length;
		for (depth = 1; end < code.length && depth; end++) {
			depth += code[end] === '(' ? 1 : code[end] === ')' ? -1 : 0;
		}
		const call = code.slice(match.index, end);
		const url = /\burl:\s*"([^"]*)"/.exec(call)?.[1];
		const local = /\bpath:\s*"([^"]*)"/.exec(call)?.[1];
		const id = /\bid:\s*"([^"]*)"/.exec(call)?.[1];
		for (let at = code.indexOf('\n', counted); at >= 0 && at < match.index; at = code.indexOf('\n', at + 1)) {
			line++;
			counted = at + 1;
		}
		const version = /"(\d[\w.+-]*)"/.exec(call.replace(/\b(url|path|id|name):\s*"[^"]*"/g, ''))?.[1] ?? '';
		const moving = /\bbranch\b/.test(call) ? 'branch' : /\brevision\b/.test(call) ? 'revision' : undefined;
		const exact = /\bexact\b/.test(call);
		if (url) {
			out.push({ name: swiftIdentity(url), spec: version, url, source: 'registry', moving, exact, line });
		} else if (local) {
			out.push({ name: swiftIdentity(local), spec: '', path: local, source: 'path', line });
		} else if (id) {
			out.push({ name: id, spec: version, source: 'registry', registry: 'swift', exact, line });
		}
	}
	return out;
}

function gemfile(text) {
	const out = [];
	const blocks = [];
	text.split('\n').forEach((raw, line) => {
		const code = raw.replace(/#(?![{]).*$/, '').trim();
		if (/\bdo(\s*\|[^|]*\|)?$/.test(code)) {
			blocks.push(/^(source|git|path)\b\s*\(?\s*["']?([^"',)\s]*)/.exec(code));
		} else if (code === 'end') {
			blocks.pop();
		}
		const match = /^gem\s*\(?\s*["']([^"']+)["'](.*)$/.exec(code);
		if (!match) {
			return;
		}
		const [, name, rest] = match;
		const option = key => new RegExp(`(\\b${key}:|:${key}\\s*=>)\\s*["']([^"']*)["']`).exec(rest)?.[2];
		const outer = blocks.findLast(Boolean);
		const git = option('git') ?? option('github') ?? option('gist') ?? (outer?.[1] === 'git' ? outer[2] : undefined);
		const local = option('path') ?? (outer?.[1] === 'path' ? outer[2] : undefined);
		const registry = option('source') ?? (outer?.[1] === 'source' ? outer[2] : undefined);
		const versions = [...rest.split(/,\s*\w+:|,\s*:\w+\s*=>/)[0].matchAll(/["']([^"']*)["']/g)].map(found => found[1]);
		out.push({
			name,
			spec: versions.join(', '),
			source: git ? 'git' : local ? 'path' : 'registry',
			url: git,
			path: local,
			registry: registry && !/rubygems\.org/.test(registry) ? registry : undefined,
			line,
		});
	});
	return out;
}

function composerJson(text) {
	const json = JSON.parse(text);
	const find = lineFinder(text);
	const out = [];
	for (const section of ['require', 'require-dev']) {
		for (const [name, spec] of Object.entries(json?.[section] ?? {})) {
			// Platform requirements (php, ext-*, lib-*) are not packages.
			if (name.includes('/') && typeof spec === 'string') {
				const moving = /(^|\s)dev-/.test(spec) ? 'branch' : undefined;
				out.push({ name, spec, section, source: 'registry', moving, line: find(new RegExp(`"${escapeRegex(name).replace(/\//g, '\\\\?/')}"\\s*:`)) });
			}
		}
	}
	return out;
}

const PARSERS = { npm: packageJson, cargo: cargoToml, python: pyproject, requirements, go: goMod, swift: packageSwift, ruby: gemfile, php: composerJson };

/** The dependencies of a manifest; throws on a file it cannot read. */
function parseManifest(kind, text) {
	const ecosystem = ecosystemOf(kind);
	return PARSERS[kind](text).map(dep => {
		const name = clean(dep.name);
		// Credentials in a URL must not reach a tooltip or a report.
		return { ...dep, name, key: normalize(ecosystem, name), spec: clean(dep.spec), url: dep.url && clean(dep.url), path: dep.path && clean(dep.path) };
	});
}

module.exports = { parseManifest, manifestKind, ecosystemOf, normalize, clean, swiftIdentity };
