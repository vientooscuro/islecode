import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const parse = require('../lib/parse');

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');

test('xcodebuild -version gives the version and build', () => {
	expect(parse.xcodebuildVersion(fixture('xcodebuild-version.txt'))).toEqual({ version: '27.2', build: '27B52' });
	expect(parse.xcodebuildVersion("xcode-select: error: tool 'xcodebuild' requires Xcode, but active developer directory '/Library/Developer/CommandLineTools' is a command line tools instance")).toBeUndefined();
});

test('pkgutil gives the Command Line Tools package version, or nothing without a receipt', () => {
	expect(parse.pkgInfo(fixture('pkgutil-clt.txt'))).toEqual({ version: '26.2.0.0.1.1764812424' });
	expect(parse.pkgInfo(fixture('pkgutil-missing.txt'))).toBeUndefined();
	expect(parse.majorMinor('26.2.0.0.1.1764812424')).toBe('26.2');
	expect(parse.majorMinor('27')).toBe('27.0');
});

test('versions compare numerically, part by part', () => {
	expect(parse.compareVersions('26.4.1', '26.4')).toBe(1);
	expect(parse.compareVersions('17.0', '17')).toBe(0);
	expect(parse.compareVersions('9.3', '17.0')).toBe(-1);
});

test('simctl runtimes keep iOS only, sorted, with availability and its reason', () => {
	const runtimes = parse.simulatorRuntimes(fixture('simctl-runtimes.json'));
	expect(runtimes.map((r: any) => r.version)).toEqual(['16.4', '17.0', '18.4', '26.4.1', '27.2', '27.3']);
	expect(runtimes[0]).toMatchObject({ name: 'iOS 16.4', available: false });
	expect(runtimes[0].error).toContain('not supported on hosts after');
	expect(runtimes.filter((r: any) => r.available).length).toBe(5);
	expect(parse.simulatorRuntimes('not json')).toBeUndefined();
});

test('showsdks gives the iOS simulator SDK version', () => {
	expect(parse.simulatorSdk(fixture('showsdks.json'))).toEqual({ version: '27.2', name: 'Simulator - iOS 27.2' });
	expect(parse.simulatorSdk('[]')).toBeUndefined();
});

test('df rows keep a mount point with spaces; du maps paths to KiB', () => {
	const one = parse.diskFree(fixture('df-one-volume.txt'));
	expect(one).toHaveLength(2);
	expect(one[0]).toMatchObject({ freeKB: 18100212, totalKB: 971350180, capacity: 99, mount: '/System/Volumes/Data' });
	expect(parse.diskFree(fixture('df-two-volumes.txt'))[1]).toMatchObject({ freeKB: 7245288, mount: '/Volumes/Build Disk' });
	expect(parse.diskUsage(fixture('du.txt')).get('/Users/dev/Library/Developer/Xcode/DerivedData')).toBe(128019132);
});

test('the PODS section of a lock gives top-level pods only, and the two locks are compared pod by pod', () => {
	const pods = parse.lockedPods(fixture('Podfile.lock'));
	expect([...pods.entries()]).toEqual([['Alamofire', '5.9.0'], ['FirebaseCore', '12.1.0'], ['FirebaseCoreInternal', '12.1.0'], ['SnapKit', '5.7.1']]);
	expect(parse.podDifferences(fixture('Podfile.lock'), fixture('Manifest.lock'))).toEqual([]);
	expect(parse.podDifferences(fixture('Podfile.lock'), fixture('Manifest-stale.lock'))).toEqual([
		{ name: 'Alamofire', wanted: '5.9.0', installed: '5.8.1' },
		{ name: 'FirebaseCoreInternal', wanted: '12.1.0', installed: undefined },
	]);
	expect(parse.cocoapodsVersion(fixture('Podfile.lock'))).toBe('1.16.2');
	expect(parse.podfileChecksum(fixture('Podfile.lock'))).toMatch(/^[0-9a-f]{40}$/);
});

test('a Gemfile lists cocoapods unless the line is a comment, and marks an Apple project', () => {
	expect(parse.gemfileListsCocoapods(fixture('Gemfile.txt'))).toBe(true);
	expect(parse.gemfileListsCocoapods("# gem 'cocoapods'\ngem 'rails'")).toBe(false);
	expect(parse.gemfileIsApple("gem 'fastlane'")).toBe(true);
	expect(parse.gemfileIsApple("gem 'rails'\ngem 'cocoapods-keys'")).toBe(false);
});

test('Package.resolved pins from versions 1 and 3, and pins without a checkout', () => {
	const pins = parse.packagePins(fixture('Package-v2.resolved'));
	expect(pins).toEqual([
		{ identity: 'rxswift', location: 'https://github.com/ReactiveX/RxSwift.git', version: '6.9.0' },
		{ identity: 'swift-log', location: 'https://github.com/apple/swift-log.git', version: '1.6.2' },
		{ identity: 'tocropviewcontroller', location: 'https://github.com/TimOliver/TOCropViewController', version: 'main' },
	]);
	expect(parse.packagePins(fixture('Package-v1.resolved'))).toEqual([{ identity: 'snapkit', location: 'https://github.com/SnapKit/SnapKit.git', version: '5.6.0' }]);
	// Xcode names checkouts after the URL (RxSwift, TOCropViewController), SwiftPM after the identity.
	expect(parse.missingCheckouts(pins, ['RxSwift', 'TOCropViewController']).map((pin: any) => pin.identity)).toEqual(['swift-log']);
	expect(parse.missingCheckouts(pins, ['rxswift', 'swift-log', 'tocropviewcontroller'])).toEqual([]);
	expect(parse.packagePins('{')).toBeUndefined();
});

test('the deployment target is the lowest of the build settings, the Podfile and Package.swift', () => {
	expect(parse.deploymentTargets({ buildSettings: fixture('pbxproj-grep.txt') })).toEqual({ minimum: '15.0', maximum: '16.4' });
	expect(parse.deploymentTargets({ podfile: fixture('Podfile.txt') })).toEqual({ minimum: '15.0', maximum: '15.0' });
	expect(parse.deploymentTargets({ packageSwift: 'platforms: [.iOS(.v16), .macOS(.v13)]' })?.minimum).toBe('16');
	expect(parse.deploymentTargets({ packageSwift: 'platforms: [.iOS(.v17_4)]' })?.minimum).toBe('17.4');
	expect(parse.deploymentTargets({ packageSwift: 'platforms: [.iOS("15.2")]' })?.minimum).toBe('15.2');
	expect(parse.deploymentTargets({ buildSettings: 'IPHONEOS_DEPLOYMENT_TARGET = "14.0"\n', podfile: "platform :ios, '13.0'" })).toEqual({ minimum: '13.0', maximum: '14.0' });
	expect(parse.deploymentTargets({})).toBeUndefined();
});

test('LFS: .gitattributes routes files through the filter; ls-files marks pointers with a minus', () => {
	expect(parse.usesLfs(fixture('gitattributes-lfs.txt'))).toBe(true);
	expect(parse.usesLfs('# *.mov filter=lfs\n*.pbxproj merge=union')).toBe(false);
	expect(parse.lfsPointers(fixture('lfs-ls-files.txt'))).toEqual(['Models/Segmentation.mlmodel', 'Models/Face Mesh.mlmodelc/model.espresso.weights']);
});

test('git: a linked worktree has a git dir apart from the common dir; the main worktree is listed first', () => {
	expect(parse.gitDirs(fixture('git-rev-parse-linked.txt'))).toEqual({ gitDir: '/Users/dev/src/App/.git/worktrees/App-feature', commonDir: '/Users/dev/src/App/.git', topLevel: '/Users/dev/src/App-feature', linked: true });
	expect(parse.gitDirs(fixture('git-rev-parse-main.txt'))?.linked).toBe(false);
	expect(parse.gitDirs('')).toBeUndefined();
	const list = parse.worktrees(fixture('git-worktree-list.txt'));
	expect(list.map((item: any) => [item.path, item.branch, item.prunable])).toEqual([
		['/Users/dev/src/App', 'main', false],
		['/Users/dev/src/App-feature', 'feature/login', false],
		['/private/tmp/App-old', undefined, true],
	]);
	expect(parse.worktrees('worktree /srv/App.git\nbare\n')[0].bare).toBe(true);
});
