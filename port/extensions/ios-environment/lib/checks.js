'use strict';
// The verdicts of the Environment view: each check reads the facts the probes gathered (lib/probes.js) and returns
// { id, label, status: 'ok' | 'warning' | 'error' | 'pending', summary, details, actions }, or undefined when it does
// not apply to this folder. Pure: tests feed them recorded tool output.
const path = require('node:path');
const { compareVersions, majorMinor, versionParts, podDifferences, podfileChecksum, cocoapodsVersion, missingCheckouts } = require('./parse');
const { formatSize, gigabytes } = require('./derived-data');

const SEVERITY = { ok: 0, pending: 0, warning: 1, error: 2 };
const action = (title, command, ...args) => ({ title, command, args });
const SELECT_XCODE = action('Select Xcode Version...', 'rscode.environment.selectXcode');

function xcode(facts) {
	const id = 'xcode';
	const label = 'Xcode';
	const effective = facts.env.developerDir || facts.xcodeSelect;
	const actions = facts.xcodeExtension ? [SELECT_XCODE] : [];
	if (facts.xcode === undefined) return { id, label, status: 'pending', summary: 'Checking...', details: [], actions };
	if (!facts.xcode.version) {
		const usesCommandLineTools = /CommandLineTools/.test(effective ?? '');
		return {
			id, label, status: 'error', actions,
			summary: usesCommandLineTools ? 'The developer directory is the Command Line Tools: building iOS apps needs Xcode' : 'xcodebuild did not report a version',
			details: [effective ? `Developer directory: ${effective}` : 'No developer directory', facts.xcode?.error].filter(Boolean),
		};
	}
	const details = [`Developer directory: ${effective ?? 'unknown'}`];
	if (facts.xcodeSelect && effective && facts.xcodeSelect !== effective) {
		details.push(`Outside the editor, xcode-select points to ${facts.xcodeSelect}`);
	}
	const version = `${facts.xcode.version}${facts.xcode.build ? ` (${facts.xcode.build})` : ''}`;
	if (facts.configuredXcodeApp !== undefined && (facts.configuredXcodeApp || '') !== (facts.env.xcodeApp || '')) {
		return {
			id, label, status: 'warning', details, actions: [action('Restart Extensions', 'rscode.environment.restartExtensions'), ...actions],
			summary: `Xcode ${version} runs until extensions restart: the setting selects ${facts.configuredXcodeApp || 'the system default'}`,
		};
	}
	return { id, label, status: 'ok', summary: `Xcode ${version}, used by the Xcode commands`, details, actions };
}

function commandLineTools(facts) {
	const id = 'clt';
	const label = 'Command Line Tools';
	const show = action('Show Install Command', 'rscode.environment.showCommand', 'xcode-select --install');
	const update = action('Open Software Update', 'rscode.environment.openSoftwareUpdate');
	if (facts.clt === undefined) return { id, label, status: 'pending', summary: 'Checking...', details: [], actions: [] };
	if (facts.clt === null) {
		return { id, label, status: 'warning', summary: 'Not installed: Homebrew and gems with native extensions need them', details: [], actions: [show] };
	}
	const clt = majorMinor(facts.clt.version);
	const details = [`Package version ${facts.clt.version}`];
	const [cltMajor] = versionParts(facts.clt.version);
	const [macMajor] = versionParts(facts.macos);
	const [xcodeMajor] = versionParts(facts.xcode?.version);
	if (macMajor && cltMajor < macMajor) {
		return { id, label, status: 'warning', details, actions: [update, show], summary: `${clt} is older than macOS ${facts.macos}: Homebrew refuses to build until they are updated` };
	}
	if (xcodeMajor && cltMajor < xcodeMajor) {
		return { id, label, status: 'warning', details, actions: [update, show], summary: `${clt} is older than Xcode ${facts.xcode.version}: tools outside Xcode compile with older headers` };
	}
	return { id, label, status: 'ok', summary: `${clt}`, details, actions: [] };
}

function simulators(facts) {
	const id = 'simulators';
	const label = 'Simulator Runtimes';
	if (facts.runtimes === undefined) return { id, label, status: 'pending', summary: 'Checking...', details: [], actions: [] };
	const download = action('Download iOS Platform...', 'rscode.environment.downloadPlatform');
	if (facts.runtimes === null) return { id, label, status: 'warning', summary: 'xcrun simctl did not list the runtimes', details: [], actions: [] };
	const available = facts.runtimes.filter(runtime => runtime.available);
	const unavailable = facts.runtimes.filter(runtime => !runtime.available);
	const details = [
		...available.map(runtime => `${runtime.name} (${runtime.build})`),
		...unavailable.map(runtime => `${runtime.name}: ${runtime.error ?? 'unavailable'}`),
	];
	const target = facts.deployment?.minimum;
	if (!available.length) {
		return { id, label, status: 'error', details, actions: [download], summary: 'No iOS simulator runtime is installed' };
	}
	const newest = available[available.length - 1];
	if (target && compareVersions(newest.version, target) < 0) {
		return { id, label, status: 'error', details, actions: [download], summary: `The project needs iOS ${target} or later; the newest runtime is ${newest.version}` };
	}
	const sdk = facts.sdk?.version && majorMinor(facts.sdk.version);
	if (sdk && !available.some(runtime => majorMinor(runtime.version) === sdk)) {
		return { id, label, status: 'error', details, actions: [download], summary: `Xcode builds with the iOS ${sdk} SDK, but the iOS ${sdk} simulator runtime is not installed` };
	}
	const range = available[0].version === newest.version ? newest.version : `${available[0].version} to ${newest.version}`;
	const oldest = target && !available.some(runtime => majorMinor(runtime.version) === majorMinor(target));
	return {
		id, label, status: 'ok', details, actions: [],
		summary: `iOS ${range}${target ? `; deployment target ${target}${oldest ? ' (no runtime of that version to test the minimum)' : ''}` : ''}`,
	};
}

function disk(facts, settings) {
	const id = 'disk';
	const label = 'Disk Space';
	if (!facts.disk) return { id, label, status: 'pending', summary: 'Checking...', details: [], actions: [] };
	const volumes = new Map();
	for (const item of facts.disk) {
		if (!item.row) continue;
		const volume = volumes.get(item.row.mount) ?? { row: item.row, uses: [] };
		volume.uses.push(item.label);
		volumes.set(item.row.mount, volume);
	}
	if (!volumes.size) return { id, label, status: 'warning', summary: 'df did not report the free space', details: [], actions: [] };
	let worst = { status: 'ok' };
	const details = [];
	for (const { row, uses } of volumes.values()) {
		const free = gigabytes(row.freeKB);
		const status = free < settings.errorGB ? 'error' : free < settings.warningGB ? 'warning' : 'ok';
		details.push(`${formatSize(row.freeKB)} free of ${formatSize(row.totalKB)} on ${row.mount} (${uses.join(', ')})`);
		if (SEVERITY[status] > SEVERITY[worst.status] || (status === worst.status && free < worst.free)) worst = { status, free, row, uses };
	}
	const actions = worst.status === 'ok' ? [] : [action(`Clean DerivedData Older Than ${settings.olderThanDays} Days...`, 'rscode.environment.cleanOldDerivedData')];
	const row = worst.row ?? [...volumes.values()][0].row;
	const summary = worst.status === 'ok'
		? `${formatSize(row.freeKB)} free`
		: worst.status === 'error'
			? `${formatSize(worst.row.freeKB)} free on the volume of ${worst.uses.join(' and ')}, under ${settings.errorGB} GB: builds and simulators fail when it fills`
			: `${formatSize(worst.row.freeKB)} free on the volume of ${worst.uses.join(' and ')}, under ${settings.warningGB} GB: a large build can fill it`;
	return { id, label, status: worst.status, summary, details, actions };
}

function derivedData(facts, settings) {
	const id = 'derivedData';
	const label = 'DerivedData';
	const data = facts.derivedData;
	if (!data) return { id, label, status: 'pending', summary: 'Checking...', details: [], actions: [] };
	const total = data.total === undefined ? 'calculating...' : data.total === null ? 'size unknown' : formatSize(data.total);
	const project = data.project;
	const details = [`Location: ${data.location}`];
	if (project) details.push(project.exists ? `This project: ${project.path} (${project.size === undefined ? 'calculating...' : formatSize(project.size)})` : 'This project has no build folder yet');
	if (data.old) details.push(`${data.old.count} project folder${data.old.count === 1 ? '' : 's'} unused for ${settings.olderThanDays} days or more`);
	const actions = [];
	if (project?.exists) actions.push(action("Clean This Project's DerivedData...", 'rscode.environment.cleanProjectDerivedData'));
	if (data.old?.count) actions.push(action(`Clean DerivedData Older Than ${settings.olderThanDays} Days...`, 'rscode.environment.cleanOldDerivedData'));
	actions.push(action('Reveal in Finder', 'rscode.environment.revealDerivedData'));
	const projectSize = project?.exists && project.size !== undefined ? `; this project ${formatSize(project.size)}` : '';
	return { id, label, status: 'ok', summary: `${total} in all${projectSize}`, details, actions };
}

function cocoapods(facts) {
	const pods = facts.pods;
	if (!pods) return undefined;
	const id = 'cocoapods';
	const label = 'CocoaPods';
	const install = action(pods.bundler ? 'Run bundle exec pod install' : 'Run pod install', 'rscode.environment.podInstall');
	const details = [`Podfile: ${path.join(pods.dir, 'Podfile')}`];
	if (pods.tool && !pods.tool.ok) {
		const fix = pods.bundler ? [action('Run bundle install', 'rscode.environment.bundleInstall')] : [action('Show Install Command', 'rscode.environment.showCommand', 'brew install cocoapods')];
		return { id, label, status: 'error', details: [...details, pods.tool.error].filter(Boolean), actions: fix, summary: pods.bundler ? 'bundle exec pod does not run: the gems in the Gemfile are not installed' : 'pod is not installed' };
	}
	if (pods.podfileLock === undefined) {
		return { id, label, status: 'error', details, actions: [install], summary: 'Podfile.lock is missing: pod install has not run' };
	}
	if (pods.manifestLock === undefined) {
		return { id, label, status: 'error', details, actions: [install], summary: 'Pods/Manifest.lock is missing: the build stops at "Check Pods Manifest.lock"' };
	}
	if (pods.manifestLock !== pods.podfileLock) {
		const differences = podDifferences(pods.podfileLock, pods.manifestLock);
		const lines = differences.map(item => `${item.name}: Podfile.lock ${item.wanted ?? 'none'}, Pods ${item.installed ?? 'none'}`);
		return { id, label, status: 'error', details: [...details, ...lines], actions: [install], summary: `Pods are out of sync with Podfile.lock${differences.length ? ` (${differences.length} pod${differences.length === 1 ? '' : 's'})` : ''}: the build stops at "Check Pods Manifest.lock"` };
	}
	const checksum = podfileChecksum(pods.podfileLock);
	if (checksum && pods.podfileSha1 && checksum !== pods.podfileSha1) {
		return { id, label, status: 'warning', details, actions: [install], summary: 'The Podfile changed after the last pod install' };
	}
	const locked = cocoapodsVersion(pods.podfileLock);
	if (locked && pods.tool?.version && majorMinor(locked) !== majorMinor(pods.tool.version)) {
		return { id, label, status: 'warning', details, actions: [], summary: `Podfile.lock was written by CocoaPods ${locked}, ${pods.bundler ? 'the bundle has' : 'pod is'} ${pods.tool.version}` };
	}
	return { id, label, status: 'ok', summary: `Pods match Podfile.lock${pods.tool?.version ? `, CocoaPods ${pods.tool.version}${pods.bundler ? ' from the bundle' : ''}` : ''}`, details, actions: [] };
}

function swiftPackages(facts) {
	const packages = facts.packages;
	if (!packages) return undefined;
	const id = 'packages';
	const label = 'Swift Packages';
	const resolve = action('Resolve Packages', 'rscode.environment.resolvePackages');
	const details = packages.resolvedPath ? [`Package.resolved: ${packages.resolvedPath}`] : [];
	if (!packages.pins) {
		return { id, label, status: 'warning', details, actions: [resolve], summary: 'Package.resolved is missing: package versions are not pinned' };
	}
	if (!packages.checkouts) {
		return { id, label, status: 'ok', details, actions: [resolve], summary: `${packages.pins.length} pinned; fetched on the first build` };
	}
	const missing = missingCheckouts(packages.pins, packages.checkouts);
	if (missing.length) {
		return { id, label, status: 'warning', details: [...details, ...missing.map(pin => `${pin.identity} ${pin.version ?? ''} is not fetched`)], actions: [resolve], summary: `${missing.length} of ${packages.pins.length} packages are not fetched` };
	}
	return { id, label, status: 'ok', details, actions: [], summary: `${packages.pins.length} packages resolved` };
}

function git(facts) {
	const info = facts.git;
	if (!info?.dirs) return undefined;
	const id = 'git';
	const label = 'Git';
	if (info.lfsUsed && !info.lfsInstalled) {
		return { id, label, status: 'error', details: ['.gitattributes routes files through Git LFS'], actions: [action('Show Install Command', 'rscode.environment.showCommand', 'brew install git-lfs && git lfs install')], summary: 'Git LFS is not installed: LFS files stay pointers and the build reads text instead of data' };
	}
	if (info.pointers?.length) {
		return { id, label, status: 'warning', details: info.pointers.slice(0, 20), actions: [action('Run git lfs pull', 'rscode.environment.lfsPull')], summary: `${info.pointers.length} LFS file${info.pointers.length === 1 ? ' is a pointer' : 's are pointers'}: their content is not downloaded` };
	}
	return { id, label, status: 'ok', details: [], actions: [], summary: info.lfsUsed ? 'Git LFS files are downloaded' : 'No Git LFS files' };
}

function worktree(facts) {
	const info = facts.worktree;
	if (!info?.linked) return undefined;
	const id = 'worktree';
	const label = 'Worktree';
	const configure = action('Configure Worktree Setup', 'rscode.environment.openSettings', 'rscode.environment.worktreeSetup');
	if (!info.main) return { id, label, status: 'ok', details: [], actions: [], summary: 'Linked worktree of a bare repository' };
	const details = [`Main checkout: ${info.main}`];
	const steps = info.steps;
	if (!steps || (!steps.copies.length && !steps.present.length && !steps.commands.length && !steps.invalid.length)) {
		return { id, label, status: 'ok', details: [...details, 'rscode.environment.worktreeSetup lists no files to copy from the main checkout'], actions: [configure], summary: 'Linked worktree' };
	}
	const problems = steps.invalid.map(item => `Cannot copy ${JSON.stringify(item.entry)}: ${item.reason}`);
	if (steps.copies.length) {
		const names = steps.copies.map(copy => path.relative(info.here, copy.to));
		return { id, label, status: 'warning', details: [...details, ...names.map(name => `Missing: ${name}`), ...problems], actions: [action('Set Up Worktree...', 'rscode.environment.setUpWorktree')], summary: `${names.length} file${names.length === 1 ? '' : 's'} the build needs ${names.length === 1 ? 'is' : 'are'} missing in this worktree: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ', ...' : ''}` };
	}
	if (problems.length) return { id, label, status: 'warning', details: [...details, ...problems], actions: [configure], summary: 'Some worktree setup entries cannot be used' };
	return { id, label, status: 'ok', details, actions: [], summary: 'Set up: every listed file is present' };
}

const CHECKS = [xcode, commandLineTools, simulators, disk, derivedData, cocoapods, swiftPackages, git, worktree];

/** Every check that applies, in display order. */
function evaluate(facts, settings) {
	return CHECKS.map(check => check(facts, settings)).filter(Boolean);
}

/** The most severe check, for the status bar: only errors show there. */
function worst(results) {
	return results.filter(result => result.status === 'error')[0];
}

module.exports = { evaluate, worst, xcode, commandLineTools, simulators, disk, derivedData, cocoapods, swiftPackages, git, worktree };
