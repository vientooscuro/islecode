'use strict';
// What a path says about a file: its language family and whether it is a test, documentation, generated or a lockfile.

const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'cargo.lock', 'gemfile.lock', 'poetry.lock', 'uv.lock', 'pipfile.lock', 'composer.lock', 'go.sum', 'podfile.lock', 'package.resolved', 'flake.lock', 'mix.lock', 'pubspec.lock', 'gradle.lockfile']);
const DOC_EXTENSIONS = new Set(['md', 'mdx', 'markdown', 'rst', 'adoc', 'asciidoc', 'txt']);
const FAMILIES = {
	c: ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'm', 'mm', 'java', 'kt', 'kts', 'swift', 'go', 'rs', 'cs', 'php', 'scala', 'dart', 'css', 'scss', 'less', 'proto', 'groovy', 'gradle', 'zig', 'vue', 'svelte'],
	hash: ['py', 'pyi', 'rb', 'sh', 'bash', 'zsh', 'fish', 'yaml', 'yml', 'toml', 'pl', 'r', 'tf', 'ex', 'exs', 'ps1', 'nix', 'cmake', 'conf', 'ini', 'env', 'properties'],
	sql: ['sql'],
	lua: ['lua'],
	markup: ['html', 'htm', 'xml', 'svg', 'plist', 'entitlements', 'storyboard', 'xib'],
};
const INDENT_SENSITIVE = new Set(['py', 'pyi', 'yaml', 'yml', 'nim', 'coffee', 'haml', 'pug', 'sass', 'fs', 'hs', 'mk']);

const baseName = path => path.slice(path.lastIndexOf('/') + 1);

function extension(path) {
	const name = baseName(path).toLowerCase();
	const dot = name.lastIndexOf('.');
	return dot < 0 ? '' : name.slice(dot + 1);
}

function family(path) {
	const ext = extension(path);
	const name = baseName(path).toLowerCase();
	if (name === 'dockerfile' || name === 'makefile' || name.startsWith('.env')) {
		return 'hash';
	}
	return Object.keys(FAMILIES).find(key => FAMILIES[key].includes(ext)) ?? 'other';
}

const isTest = path => /(^|\/)(tests?|__tests__|spec|specs|e2e|testing|fixtures|__snapshots__|__mocks__)\//i.test(path)
	|| /(\.|_|-)(test|tests|spec)\.[a-z0-9]+$/i.test(path)
	|| /(^|\/)test_[^/]*\.py$/.test(path)
	|| /[a-z0-9](Tests?|Spec)\.(swift|kt|java|cs|m|mm|scala|php)$/.test(path);

function isDoc(path) {
	const name = baseName(path);
	if (/^(license|licence|notice|authors|changelog|contributing|readme)(\.[a-z]+)?$/i.test(name)) {
		return true;
	}
	// requirements.txt and CMakeLists.txt are build inputs.
	return DOC_EXTENSIONS.has(extension(path)) && !/^(requirements[\w.-]*|cmakelists)\.txt$/i.test(name);
}

const isLockfile = path => LOCKFILES.has(baseName(path).toLowerCase());

const isGeneratedPath = path => /\.min\.(js|css)$|\.(js|css)\.map$|\.pb\.(go|cc|h|swift)$|_pb2(_grpc)?\.pyi?$|\.generated\.[a-z]+$|\.g\.dart$|(^|\/)__generated__\/|\.snap$/i.test(path);

// What each runner takes, as far as a path tells: [extensions, whether this path is picked up].
const RUNNERS = [
	[/^[mc]?[jt]sx?$/, path => /(\.|-|_)(test|spec)\.[mc]?[jt]sx?$|(^|\/)__tests__\//.test(path), path => /(^|\/)tests?\//.test(path)],
	[/^py$/, path => /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(path)],
	[/^go$/, path => /_test\.go$/.test(path)],
	// cargo takes tests/*.rs and tests/*/main.rs.
	[/^rs$/, path => /(^|\/)tests\/([^/]+|[^/]+\/main)\.rs$/.test(path)],
	[/^(swift|m|mm)$/, path => /(Tests?|Spec)\.\w+$|Tests\//.test(path)],
	[/^(java|kt|kts|scala)$/, path => /(^|\/)(Test[A-Z]\w*|\w*(Test|Tests|TestCase|IT|Spec))\.\w+$/.test(path)],
];

/** True when `from` was picked up by a test runner and `to` is not: renamed, moved or given another language. */
function stopsRunning(from, to) {
	const runner = RUNNERS.find(([ext]) => ext.test(extension(from)));
	if (!runner) {
		return false;
	}
	const [ext, named, placed] = runner;
	const same = ext.test(extension(to));
	if (named(from)) {
		// Maven and Gradle run only what stands under src/test.
		return !same || !named(to) || (/(^|\/)src\/test\//.test(from) && !/(^|\/)src\/test\//.test(to));
	}
	// node --test and mocha take a test folder whole.
	return Boolean(placed?.(from)) && (!same || !(named(to) || placed(to)));
}

module.exports = { stopsRunning, baseName, extension, family, isTest, isDoc, isLockfile, isGeneratedPath, indentSensitive: path => INDENT_SENSITIVE.has(extension(path)) || /(^|\/)makefile$/i.test(path) };
