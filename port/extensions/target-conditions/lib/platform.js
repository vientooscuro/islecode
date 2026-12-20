'use strict';
// The environment a target's `#if` conditions see: its own conditions and macros, the platform it builds for and the
// compiler. A name that some target or configuration of the project defines is false where it is not defined; a name
// none of them defines may come from somewhere the build settings do not show (a header, a script, a package) and is
// unknown.

const OS = { ios: 'iOS', macos: 'macOS', tvos: 'tvOS', watchos: 'watchOS', xros: 'visionOS' };
const OS_OF_PLATFORM = { iphoneos: 'iOS', iphonesimulator: 'iOS', macosx: 'macOS', appletvos: 'tvOS', appletvsimulator: 'tvOS', watchos: 'watchOS', watchsimulator: 'watchOS', xros: 'visionOS', xrsimulator: 'visionOS' };

/**
 * { os, catalyst, simulator, arch } of a target; a field is undefined when unknown. `chosenSdk` is false when no
 * destination was chosen: the settings are then those of the target's device SDK, so whether it is a simulator is not
 * known.
 */
function facts(target, { chosenSdk = true } = {}) {
	const supported = !target.supported.length || target.supported.includes(target.platform);
	if (!supported) return { os: undefined, catalyst: undefined, simulator: undefined, arch: undefined };
	const catalyst = target.tripleSuffix === '-macabi';
	const os = catalyst ? 'iOS' : OS[target.osPrefix] ?? OS_OF_PLATFORM[target.platform];
	const simulator = chosenSdk ? target.tripleSuffix === '-simulator' || /simulator$/.test(target.platform) : undefined;
	let arch;
	if (!chosenSdk) arch = undefined;
	else if (target.archs.length === 1) arch = target.archs[0];
	else if ((simulator || target.platform === 'macosx') && target.archs.includes(target.nativeArch)) arch = target.nativeArch;
	return { os, catalyst, simulator, arch };
}

/** [1, 2, 3] of '1.2.3'; undefined for text that is not a version. */
function version(text) {
	if (!/^\d+(\.\d+)*$/.test(text ?? '')) return undefined;
	return text.split('.').map(Number);
}

function compare(a, b) {
	for (let index = 0; index < Math.max(a.length, b.length); index++) {
		const difference = (a[index] ?? 0) - (b[index] ?? 0);
		if (difference) return Math.sign(difference);
	}
	return 0;
}

/**
 * The language version `swift()` compares with, as [low, high): the compiler's own version in its newest mode, an
 * older mode's version in a compatibility mode (Swift 6 compilers report 5.10 in Swift 5 mode).
 */
function languageRange(mode, compiler) {
	const c = version(compiler);
	const m = version(mode);
	if (!c) return undefined;
	if (!m || m[0] >= c[0]) return [c, c];
	if (m[0] === 5 && c[0] >= 6) return [[5, 10], [6]];
	if (m[0] === 4 && m[1] === 2) return [[4, 2], [5]];
	return [m, [m[0] + 1]];
}

// `>=5.9` or `<6` against [low, high): true, false or undefined when the range straddles it.
function versionTest(arg, range) {
	const match = /^(>=|<)\s*(\d+(?:\.\d+)*)$/.exec(arg.replace(/\s+/g, ''));
	if (!match || !range) return undefined;
	const wanted = version(match[2]);
	const [low, high] = range;
	let atLeast;
	if (low === high) atLeast = compare(low, wanted) >= 0;
	else if (compare(low, wanted) >= 0) atLeast = true;
	else if (compare(high, wanted) <= 0) atLeast = false;
	if (atLeast === undefined) return undefined;
	return match[1] === '>=' ? atLeast : !atLeast;
}

const KNOWN_OS = new Set(['macOS', 'iOS', 'tvOS', 'watchOS', 'visionOS', 'Linux', 'Windows', 'Android', 'FreeBSD', 'OpenBSD', 'WASI', 'Cygwin', 'Haiku', 'PS4', 'none']);

/** The Swift environment of a target: `known` is every condition some target or configuration of the project sets. */
function swiftEnv(target, { known, compiler, chosenSdk = true }) {
	const own = new Set(target.swift);
	const platform = facts(target, { chosenSdk });
	const range = languageRange(target.swiftMode, compiler);
	return {
		identifier: name => (own.has(name) ? true : known.has(name) ? false : undefined),
		call(name, arg) {
			switch (name) {
				case 'os':
					return platform.os === undefined || !KNOWN_OS.has(arg) ? undefined : arg === platform.os;
				case 'arch':
					return platform.arch === undefined ? undefined : arg === platform.arch;
				case 'targetEnvironment':
					if (arg === 'simulator') return platform.simulator;
					if (arg === 'macCatalyst') return platform.catalyst;
					return undefined;
				case 'swift':
					return versionTest(arg, range);
				case 'compiler':
					return versionTest(arg, compiler && version(compiler) ? [version(compiler), version(compiler)] : undefined);
				case '_endian':
					return arg === 'little' ? true : arg === 'big' ? false : undefined;
				case '_runtime':
					return arg === '_ObjC' ? true : arg === '_Native' ? false : undefined;
				case '_pointerBitWidth':
					if (platform.arch === undefined) return undefined;
					return arg === (platform.arch === 'arm64_32' ? '_32' : '_64');
				case '_ptrauth':
					if (platform.arch === undefined) return undefined;
					return arg === '_arm64e' || arg === 'arm64e' ? platform.arch === 'arm64e' : arg === '_none' ? platform.arch !== 'arm64e' : undefined;
			}
			// canImport, hasFeature, hasAttribute and the rest depend on more than the build settings.
			return undefined;
		},
	};
}

const bool = value => (value === undefined ? undefined : value ? '1' : '0');

/** TargetConditionals.h and the compiler's predefined macros for a platform, '1'/'0' or undefined when unknown. */
function platformMacros({ os, catalyst, simulator, arch }) {
	const iphone = os === undefined ? undefined : os !== 'macOS';
	const and = (a, b) => (a === false || b === false ? false : a === undefined || b === undefined ? undefined : true);
	return {
		TARGET_OS_MAC: '1',
		TARGET_OS_OSX: bool(os === undefined ? undefined : os === 'macOS'),
		TARGET_OS_IPHONE: bool(iphone),
		TARGET_OS_IOS: bool(os === undefined ? undefined : os === 'iOS'),
		TARGET_OS_MACCATALYST: bool(catalyst),
		TARGET_OS_TV: bool(os === undefined ? undefined : os === 'tvOS'),
		TARGET_OS_WATCH: bool(os === undefined ? undefined : os === 'watchOS'),
		TARGET_OS_VISION: bool(os === undefined ? undefined : os === 'visionOS'),
		TARGET_OS_SIMULATOR: bool(simulator),
		TARGET_IPHONE_SIMULATOR: bool(simulator),
		TARGET_OS_EMBEDDED: bool(and(and(iphone, simulator === undefined ? undefined : !simulator), catalyst === undefined ? undefined : !catalyst)),
		TARGET_CPU_ARM64: bool(arch === undefined ? undefined : arch.startsWith('arm64')),
		TARGET_CPU_X86_64: bool(arch === undefined ? undefined : arch === 'x86_64'),
	};
}

const ARCH_MACROS = { arm64: ['__arm64__', '__aarch64__', '__LP64__'], arm64e: ['__arm64__', '__aarch64__', '__arm64e__', '__LP64__'], x86_64: ['__x86_64__', '__LP64__'], arm64_32: ['__arm64__', '__ARM64_ARCH_8_32__'] };
const ALL_ARCH_MACROS = new Set(Object.values(ARCH_MACROS).flat());
const number = value => (/^(0[xX][0-9A-Fa-f]+|[0-9]+)[uUlL]*$/.test(value) ? Number(value.replace(/[uUlL]+$/, '')) : undefined);

/**
 * The C environment of a target for one file: `defines` are the names the file itself defines or undefines (unknown),
 * `knownMacros` every macro some target or configuration sets.
 */
function cEnv(target, { knownMacros, defines, languageId, chosenSdk = true }) {
	const own = new Map(target.objc);
	const platform = facts(target, { chosenSdk });
	const fixed = { __APPLE__: '1', __MACH__: '1', __OBJC__: languageId === 'objective-c' || languageId === 'objective-cpp' ? '1' : undefined, ...platformMacros(platform) };
	const cpp = languageId === 'objective-cpp' || languageId === 'cpp';
	return {
		macro(name) {
			if (defines.has(name)) return { defined: undefined };
			if (own.has(name)) return { defined: true, value: number(own.get(name)) };
			if (name === '__cplusplus') return { defined: cpp, value: undefined };
			if (ALL_ARCH_MACROS.has(name)) {
				if (platform.arch === undefined) return { defined: undefined };
				return (ARCH_MACROS[platform.arch] ?? []).includes(name) ? { defined: true, value: 1 } : { defined: false };
			}
			if (name in fixed) {
				const value = fixed[name];
				if (value === undefined) return name === '__OBJC__' ? { defined: false } : { defined: true, value: undefined };
				return { defined: true, value: Number(value) };
			}
			return knownMacros.has(name) ? { defined: false } : { defined: undefined };
		},
	};
}

module.exports = { facts, languageRange, versionTest, swiftEnv, cEnv, platformMacros, version };
