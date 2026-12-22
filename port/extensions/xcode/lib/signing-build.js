'use strict';
// Signing one build by an xcconfig outside the project: which targets need a profile, and the file that gives each its
// own. `-xcconfig` stands over the project, its conditional settings and its targets, so the project does not change.
const path = require('node:path');

const TEAM = /^[A-Z0-9]{10}$/;
const FINGERPRINT = /^[0-9A-F]{40}$/;
const UUID = /^[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/;
const BUNDLE = /^[A-Za-z0-9.-]+$/;
// Frameworks, libraries, packages and hosted unit tests are signed without a profile.
const PROFILED = /^com\.apple\.product-type\.(?:application(?:\..+)?|app-extension(?:\..+)?|extensionkit-extension|watchkit2-extension|tv-app-extension|bundle\.ui-testing|system-extension|driver-extension)$/;

/** `$(PRODUCT_BUNDLE_IDENTIFIER:c99extidentifier)`: other characters than letters, digits and _ become _. */
const macro = bundleId => bundleId.replace(/^[^A-Za-z_]|[^A-Za-z0-9_]/g, '_');

/** The targets of `xcodebuild -showBuildSettings -json` that need a profile, once each. */
function signedTargets(text) {
	const found = new Map();
	for (const { target, buildSettings: settings } of JSON.parse(text)) {
		if (!PROFILED.test(settings?.PRODUCT_TYPE ?? '') || settings.CODE_SIGNING_ALLOWED === 'NO' || /simulator$|^macosx$/.test(settings.PLATFORM_NAME ?? '') || !settings.PRODUCT_BUNDLE_IDENTIFIER) continue;
		found.set(`${settings.PROJECT_FILE_PATH}\0${target}`, {
			target,
			project: settings.PROJECT_FILE_PATH,
			productType: settings.PRODUCT_TYPE,
			// Xcode installs a runner of its own around a UI test bundle, and that is what the profile covers.
			bundleId: settings.PRODUCT_TYPE.endsWith('ui-testing') ? `${settings.PRODUCT_BUNDLE_IDENTIFIER}.xctrunner` : settings.PRODUCT_BUNDLE_IDENTIFIER,
			setting: settings.PRODUCT_BUNDLE_IDENTIFIER,
			platform: settings.PLATFORM_NAME,
			team: settings.DEVELOPMENT_TEAM ?? '',
			manual: settings.CODE_SIGN_STYLE === 'Manual',
			appClip: settings.PRODUCT_TYPE.endsWith('.on-demand-install-capable'),
			entitlements: settings.CODE_SIGN_ENTITLEMENTS ? path.resolve(settings.SRCROOT ?? '/', settings.CODE_SIGN_ENTITLEMENTS) : undefined,
		});
	}
	return [...found.values()];
}

/** The names of the targets a build of `names` also builds in the same project: a scheme's settings list only its own. */
function withDependencies(project, names) {
	const byId = new Map(project.targets.map(target => [target.id, target]));
	const queue = project.targets.filter(target => names.includes(target.name));
	const seen = new Set(queue);
	for (const target of queue) {
		for (const id of project.objects[target.id]?.dependencies ?? []) {
			const next = byId.get(project.objects[id]?.target);
			if (next && !seen.has(next)) {
				seen.add(next);
				queue.push(next);
			}
		}
	}
	return queue.map(target => target.name);
}

/** The apps and extensions that `names` embed and no target of the project makes: another project signs them. */
function foreignProducts(project, names) {
	const { objects } = project;
	const own = new Set(project.targets.map(target => objects[target.id]?.productReference));
	const found = new Set();
	for (const target of project.targets.filter(target => names.includes(target.name))) {
		for (const phase of (objects[target.id]?.buildPhases ?? []).map(id => objects[id]).filter(phase => phase?.isa === 'PBXCopyFilesBuildPhase')) {
			for (const reference of (phase.files ?? []).map(id => objects[id]?.fileRef)) {
				const product = objects[reference]?.path ?? objects[reference]?.name ?? '';
				if (!own.has(reference) && /\.(?:app|appex)$/.test(product)) found.add(path.basename(product));
			}
		}
	}
	return [...found];
}

// The options of `xcodebuild -help` with a value, after which a word like `build` is no action. -only-testing and
// -skip-testing take theirs after a colon.
const VALUED = new Set(['-project', '-workspace', '-scheme', '-target', '-configuration', '-destination', '-destination-timeout', '-sdk', '-arch', '-toolchain', '-jobs', '-xcconfig',
	'-derivedDataPath', '-archivePath', '-resultBundlePath', '-resultStreamPath', '-resultBundleVersion', '-clonedSourcePackagesDirPath', '-packageCachePath', '-packageAuthorizationProvider',
	'-packageDependencySCMToRegistryTransformation', '-packageFingerprintPolicy', '-packageSigningEntityPolicy', '-defaultPackageRegistryURL', '-scmProvider',
	'-authenticationKeyPath', '-authenticationKeyID', '-authenticationKeyIssuerID',
	'-enableAddressSanitizer', '-enableThreadSanitizer', '-enableUndefinedBehaviorSanitizer', '-enableCodeCoverage', '-enablePerformanceTestsDiagnostics', '-enableCodesizeProfile', '-codesizeProfileOutputDir',
	'-testPlan', '-testProductsPath', '-xctestrun', '-testLanguage', '-testRegion', '-test-iterations', '-test-timeouts-enabled', '-test-repetition-relaunch-enabled', '-only-test-configuration', '-skip-test-configuration',
	'-default-test-execution-time-allowance', '-maximum-test-execution-time-allowance', '-parallel-testing-enabled', '-parallel-testing-worker-count', '-maximum-parallel-testing-workers',
	'-maximum-concurrent-test-device-destinations', '-maximum-concurrent-test-simulator-destinations', '-collect-test-diagnostics', '-test-enumeration-format', '-test-enumeration-output-path', '-test-enumeration-style']);
const DROPPED = new Set(['-resultBundlePath', '-resultStreamPath', '-archivePath', '-allowProvisioningUpdates', '-showBuildTimingSummary', '-quiet', '-verbose', '-hideShellScriptEnvironment', '-enumerate-tests']);

/** The words of an xcodebuild call, each option with its value. */
function words(args) {
	const found = [];
	for (let index = 0; index < args.length; index++) {
		found.push(VALUED.has(args[index]) && index + 1 < args.length ? [args[index], args[++index]] : [args[index]]);
	}
	return found;
}

const isAction = ([word, value]) => value === undefined && !word.startsWith('-') && !word.includes('=');

/** The actions of the call, as `build` and `archive`. */
const actionsOf = args => words(args).filter(isAction).map(([word]) => word);

/** The same build, asked to print its settings instead. The action stays: `archive` builds another configuration. */
const settingsArgs = args => [...words(args).filter(([option]) => !DROPPED.has(option)).flat(), '-showBuildSettings', '-json'];

const SHARED = new Set(['-xcconfig', '-toolchain', '-clonedSourcePackagesDirPath', '-packageCachePath']);

/** What a second call over targets of the same build has to repeat: NAME=value and where the packages are. */
const sharedArgs = args => words(args).filter(([word, value]) => SHARED.has(word) || value === undefined && !word.startsWith('-') && word.includes('=')).flat();

/** xcodebuild takes one -xcconfig: the user's own is taken out, to be included in ours. */
function takeXcconfig(args) {
	const at = args.indexOf('-xcconfig');
	return at < 0 || !args[at + 1] ? { args } : { args: [...args.slice(0, at), ...args.slice(at + 2)], file: args[at + 1] };
}

/**
 * The text of the xcconfig: { team, certificate, targets: [{ setting, uuid }], includes }. Each target looks its profile
 * up by its bundle id, so a target without an entry gets an empty one, as a framework and a package need it.
 */
function xcconfig({ team, certificate, targets, includes = [] }) {
	if (!TEAM.test(team) || !FINGERPRINT.test(certificate) || targets.length === 0) throw new Error('The build has no team, certificate or target to sign.');
	const profiles = new Map();
	for (const { setting, uuid } of targets) {
		if (!BUNDLE.test(setting) || !UUID.test(uuid)) throw new Error(`${setting} has no usable bundle id or provisioning profile.`);
		const name = macro(setting);
		if (profiles.has(name) && profiles.get(name).setting !== setting) throw new Error(`The bundle ids ${profiles.get(name).setting} and ${setting} are too alike to sign in one build.`);
		profiles.set(name, { setting, uuid });
	}
	for (const file of includes) {
		if (!path.isAbsolute(file) || /["\r\n]/.test(file)) throw new Error(`The xcconfig ${file} cannot be included.`);
	}
	return [
		...includes.map(file => `#include "${file}"`),
		'CODE_SIGN_STYLE = Manual',
		`DEVELOPMENT_TEAM = ${team}`,
		`CODE_SIGN_IDENTITY = ${certificate}`,
		'PROVISIONING_PROFILE =',
		'PROVISIONING_PROFILE_SPECIFIER = $(RSCODE_PROFILE_$(PRODUCT_BUNDLE_IDENTIFIER:c99extidentifier))',
		...[...profiles].map(([name, { uuid }]) => `RSCODE_PROFILE_${name} = ${uuid}`),
		'',
	].join('\n');
}

module.exports = { VALUED, signedTargets, withDependencies, foreignProducts, actionsOf, settingsArgs, sharedArgs, takeXcconfig, xcconfig };
