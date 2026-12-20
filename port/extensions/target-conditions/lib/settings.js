'use strict';
// What `xcodebuild -showBuildSettings -json -alltargets` says about conditional compilation, per target: Swift's
// active conditions (SWIFT_ACTIVE_COMPILATION_CONDITIONS and `-D` in OTHER_SWIFT_FLAGS), the C macros of
// GCC_PREPROCESSOR_DEFINITIONS and `-D` in OTHER_CFLAGS, and the platform facts behind `os()`, `arch()` and
// `targetEnvironment()`. Only these fields are kept, so a cache entry is a few hundred bytes per target.

const MAX_DEPTH = 8;

/** Expands `$(NAME)` and `${NAME}` from `settings`; `$(inherited)` and names it lacks expand to nothing. */
function expand(value, settings, depth = 0) {
	if (typeof value !== 'string') return '';
	if (depth > MAX_DEPTH) return value;
	return value.replace(/\$[({]([A-Za-z0-9_]+)(?::[^)}]*)?[)}]/g, (_, name) => (name === 'inherited' || settings[name] === undefined ? '' : expand(String(settings[name]), settings, depth + 1)));
}

/** Splits a build setting into words as Xcode does: whitespace separates, quotes and backslashes group. */
function words(value) {
	const out = [];
	let word = '';
	let quote;
	let has = false;
	for (let index = 0; index < value.length; index++) {
		const char = value[index];
		if (char === '\\' && index + 1 < value.length) {
			word += value[++index];
			has = true;
		} else if (quote) {
			if (char === quote) quote = undefined;
			else word += char;
		} else if (char === '"' || char === "'") {
			quote = char;
			has = true;
		} else if (/\s/.test(char)) {
			if (has || word) out.push(word);
			word = '';
			has = false;
		} else {
			word += char;
		}
	}
	if (has || word) out.push(word);
	return out;
}

// Flags whose next word belongs to another tool: `-Xcc -DFOO` defines FOO for the Clang importer, not for Swift.
const TAKES_ARGUMENT = new Set(['-Xcc', '-Xfrontend', '-Xllvm', '-Xlinker', '-Xclang', '-plugin-path', '-load-plugin-library', '-load-plugin-executable', '-module-name', '-target', '-sdk', '-I', '-F', '-L', '-include']);

/** The names `-D NAME` and `-DNAME` define in a flags setting, with their value when one is given (`-DLEVEL=2`). */
function defineFlags(value) {
	const out = [];
	const list = words(value);
	for (let index = 0; index < list.length; index++) {
		const word = list[index];
		if (TAKES_ARGUMENT.has(word)) {
			index++;
		} else if (word === '-D' && index + 1 < list.length) {
			out.push(list[++index]);
		} else if (word.startsWith('-D') && word.length > 2) {
			out.push(word.slice(2));
		}
	}
	return out;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `NAME=VALUE` and `NAME` to [name, value]; a value that is not an integer literal is kept as text. */
function macro(definition) {
	const eq = definition.indexOf('=');
	const name = eq === -1 ? definition : definition.slice(0, eq);
	if (!NAME.test(name)) return undefined;
	return [name, eq === -1 ? '1' : definition.slice(eq + 1)];
}

function target(entry) {
	const raw = entry.buildSettings ?? {};
	const value = key => expand(raw[key], raw);
	const swift = new Set();
	for (const word of words(value('SWIFT_ACTIVE_COMPILATION_CONDITIONS'))) if (NAME.test(word)) swift.add(word);
	for (const word of defineFlags(value('OTHER_SWIFT_FLAGS'))) if (NAME.test(word)) swift.add(word);
	const objc = new Map();
	for (const word of words(value('GCC_PREPROCESSOR_DEFINITIONS'))) {
		const pair = macro(word);
		if (pair) objc.set(pair[0], pair[1]);
	}
	for (const word of defineFlags(value('OTHER_CFLAGS'))) {
		const pair = macro(word);
		if (pair) objc.set(pair[0], pair[1]);
	}
	const platform = value('PLATFORM_NAME');
	return {
		name: entry.target ?? raw.TARGET_NAME,
		productType: value('PRODUCT_TYPE'),
		platform,
		supported: words(value('SUPPORTED_PLATFORMS')),
		osPrefix: value('SWIFT_PLATFORM_TARGET_PREFIX'),
		tripleSuffix: value('LLVM_TARGET_TRIPLE_SUFFIX'),
		swiftMode: value('EFFECTIVE_SWIFT_VERSION') || value('SWIFT_VERSION'),
		archs: words(value('ARCHS')),
		nativeArch: value('NATIVE_ARCH_ACTUAL'),
		xcodeVersion: value('XCODE_VERSION_ACTUAL'),
		swift: [...swift],
		objc: [...objc],
	};
}

/**
 * The targets of a `-showBuildSettings -json` output, once each: xcodebuild lists a target again for every target
 * that depends on it. Throws when the text is not that JSON.
 */
function parseShowBuildSettings(text) {
	let entries;
	try {
		entries = JSON.parse(text);
	} catch {
		throw new Error('xcodebuild -showBuildSettings did not print JSON');
	}
	if (!Array.isArray(entries)) throw new Error('xcodebuild -showBuildSettings printed no list of targets');
	const byName = new Map();
	for (const entry of entries) {
		const parsed = target(entry);
		if (parsed.name && !byName.has(parsed.name)) byName.set(parsed.name, parsed);
	}
	return [...byName.values()];
}

/** The SDK argument for a destination of the rscode.xcode extension (`{ type }`), or undefined for none. */
function sdkFor(destination) {
	const type = destination?.type ?? '';
	if (type === 'macOS' || type === 'macCatalyst') return 'macosx';
	const platform = /^(iOS|watchOS|tvOS|visionOS|xrOS)(Simulator|Device)?$/.exec(type);
	if (!platform) return undefined;
	const base = { iOS: 'iphone', watchOS: 'watch', tvOS: 'appletv', visionOS: 'xr', xrOS: 'xr' }[platform[1]];
	return base + (platform[2] === 'Simulator' ? 'simulator' : 'os');
}

function showBuildSettingsArgs(project, configuration, sdk) {
	return ['-showBuildSettings', '-json', '-project', project, '-alltargets', '-configuration', configuration, ...(sdk ? ['-sdk', sdk] : [])];
}

/** `swift --version` to the compiler version ('6.4.2'). */
function parseSwiftVersion(text) {
	return /\bSwift version (\d+(?:\.\d+){0,2})/.exec(text)?.[1];
}

module.exports = { expand, words, defineFlags, parseShowBuildSettings, sdkFor, showBuildSettingsArgs, parseSwiftVersion };
