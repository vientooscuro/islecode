'use strict';
// The scheme's Diagnostics options (Xcode: Edit Scheme > Run > Diagnostics, and Arguments), kept as settings under
// rscode.xcode.diagnostics.* and applied to Run, Debug and Test. Pure: the settings reader is passed in.

const BOOLEANS = ['addressSanitizer', 'threadSanitizer', 'undefinedBehaviorSanitizer', 'mainThreadChecker', 'mallocScribble', 'mallocGuardEdges', 'mallocStackLogging', 'zombieObjects'];
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// The simulator maps its runtime's own /Developer onto the app, which is where Xcode loads the checker from.
const MAIN_THREAD_CHECKER = '/Developer/usr/lib/libMainThreadChecker.dylib';

function fromSettings(get) {
	const diagnostics = Object.fromEntries(BOOLEANS.map(name => [name, get(name) === true]));
	const args = get('launchArguments');
	const environment = get('environment');
	diagnostics.launchArguments = Array.isArray(args) ? args.filter(arg => typeof arg === 'string' && arg !== '') : [];
	diagnostics.environment = Object.fromEntries(Object.entries(environment && typeof environment === 'object' ? environment : {}).filter(([name, value]) => NAME.test(name) && typeof value === 'string'));
	return diagnostics;
}

function validate(diagnostics) {
	if (diagnostics.addressSanitizer && diagnostics.threadSanitizer) {
		return 'Address Sanitizer and Thread Sanitizer cannot run together. Turn one off in the rscode.xcode.diagnostics settings.';
	}
	return undefined;
}

const isActive = diagnostics => BOOLEANS.some(name => diagnostics[name]) || diagnostics.launchArguments.length > 0 || Object.keys(diagnostics.environment).length > 0;

// Sanitizers are compiled in, so they are build settings; they are passed only when on, so the scheme's own stay.
function buildFlags(diagnostics) {
	return [
		...(diagnostics.addressSanitizer ? ['-enableAddressSanitizer', 'YES'] : []),
		...(diagnostics.threadSanitizer ? ['-enableThreadSanitizer', 'YES'] : []),
		...(diagnostics.undefinedBehaviorSanitizer ? ['-enableUndefinedBehaviorSanitizer', 'YES'] : []),
	];
}

function launchEnvironment(diagnostics, developerDir) {
	return {
		...(diagnostics.mallocScribble ? { MallocScribble: '1' } : {}),
		...(diagnostics.mallocGuardEdges ? { MallocGuardEdges: '1' } : {}),
		...(diagnostics.mallocStackLogging ? { MallocStackLogging: '1' } : {}),
		...(diagnostics.zombieObjects ? { NSZombieEnabled: 'YES' } : {}),
		...(diagnostics.mainThreadChecker ? { DYLD_INSERT_LIBRARIES: developerDir ? `${developerDir}/usr/lib/libMainThreadChecker.dylib` : MAIN_THREAD_CHECKER, MTC_RESET_INSERT_LIBRARIES: 'NO' } : {}),
		...diagnostics.environment,
	};
}

const launchArguments = diagnostics => [...diagnostics.launchArguments];

// simctl launch and xcodebuild test hand on only the variables that carry their prefix.
function prefixed(environment, prefix) {
	return Object.fromEntries(Object.entries(environment).map(([name, value]) => [`${prefix}${name}`, value]));
}

// Flags go in front of the action (the last argument: build, test) of an argument list that already ends with it.
function withFlags(args, flags) {
	return flags.length === 0 ? args : [...args.slice(0, -1), ...flags, args.at(-1)];
}

module.exports = { withFlags, BOOLEANS, fromSettings, validate, isActive, buildFlags, launchEnvironment, launchArguments, prefixed };
