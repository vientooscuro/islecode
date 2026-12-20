import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const checks = require('../lib/checks');
const parse = require('../lib/parse');

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const XCODE_DIR = '/Applications/Xcode.app/Contents/Developer';
const settings = { warningGB: 30, errorGB: 10, olderThanDays: 14 };
const sha1 = (text: string) => require('node:crypto').createHash('sha1').update(text).digest('hex');
const titles = (result: any) => result.actions.map((action: any) => action.title);

function machine(overrides: any = {}) {
	return {
		env: { developerDir: undefined, xcodeApp: undefined },
		configuredXcodeApp: '',
		xcodeExtension: true,
		xcodeSelect: XCODE_DIR,
		xcode: parse.xcodebuildVersion(fixture('xcodebuild-version.txt')),
		sdk: parse.simulatorSdk(fixture('showsdks.json')),
		clt: { version: '27.2.0.0.1.1770000000' },
		macos: '27.2.1',
		runtimes: parse.simulatorRuntimes(fixture('simctl-runtimes.json')),
		...overrides,
	};
}

test('Xcode: the selected one is reported with its build and offers Select Xcode Version', () => {
	const result = checks.xcode(machine());
	expect(result).toMatchObject({ status: 'ok', summary: 'Xcode 27.2 (27B52), used by the Xcode commands' });
	expect(titles(result)).toEqual(['Select Xcode Version...']);
	expect(titles(checks.xcode(machine({ xcodeExtension: false })))).toEqual([]);
	expect(checks.xcode(machine({ xcode: undefined })).status).toBe('pending');
});

test('Xcode: a developer directory on the Command Line Tools is an error', () => {
	const result = checks.xcode(machine({ xcodeSelect: '/Library/Developer/CommandLineTools', xcode: { error: "xcode-select: error: tool 'xcodebuild' requires Xcode" } }));
	expect(result.status).toBe('error');
	expect(result.summary).toContain('building iOS apps needs Xcode');
	expect(result.details).toContain("xcode-select: error: tool 'xcodebuild' requires Xcode");
});

test('Xcode: a setting changed since the extension host started asks for a restart; xcode-select elsewhere is noted', () => {
	const pending = checks.xcode(machine({ configuredXcodeApp: '/Applications/Xcode-26.3.app' }));
	expect(pending.status).toBe('warning');
	expect(titles(pending)).toEqual(['Restart Extensions', 'Select Xcode Version...']);
	const chosen = machine({ env: { developerDir: '/Applications/Xcode-26.3.app/Contents/Developer', xcodeApp: '/Applications/Xcode-26.3.app' }, configuredXcodeApp: '/Applications/Xcode-26.3.app' });
	const result = checks.xcode(chosen);
	expect(result.status).toBe('ok');
	expect(result.details).toEqual(['Developer directory: /Applications/Xcode-26.3.app/Contents/Developer', `Outside the editor, xcode-select points to ${XCODE_DIR}`]);
	// Without the Xcode extension there is no setting to compare.
	expect(checks.xcode(machine({ configuredXcodeApp: undefined, xcodeExtension: false })).status).toBe('ok');
});

test('Command Line Tools older than macOS or Xcode warn (Homebrew refuses them); missing ones offer the install command', () => {
	const old = checks.commandLineTools(machine({ clt: parse.pkgInfo(fixture('pkgutil-clt.txt')) }));
	expect(old.status).toBe('warning');
	expect(old.summary).toBe('26.2 is older than macOS 27.2.1: Homebrew refuses to build until they are updated');
	expect(titles(old)).toEqual(['Open Software Update', 'Show Install Command']);
	expect(old.actions[1].args).toEqual(['xcode-select --install']);
	const behindXcode = checks.commandLineTools(machine({ clt: parse.pkgInfo(fixture('pkgutil-clt.txt')), macos: '26.4' }));
	expect(behindXcode.summary).toBe('26.2 is older than Xcode 27.2: tools outside Xcode compile with older headers');
	expect(checks.commandLineTools(machine())).toMatchObject({ status: 'ok', summary: '27.2' });
	expect(checks.commandLineTools(machine({ clt: null }))).toMatchObject({ status: 'warning' });
	expect(checks.commandLineTools(machine({ clt: undefined })).status).toBe('pending');
});

test('Simulator runtimes: present for the SDK and the deployment target', () => {
	const result = checks.simulators(machine({ deployment: { minimum: '17.0' } }));
	expect(result).toMatchObject({ status: 'ok', summary: 'iOS 17.0 to 27.3; deployment target 17.0' });
	expect(result.details).toContain('iOS 16.4: The iOS 16.4 simulator runtime is not supported on hosts after macOS 26.99.99.');
	expect(checks.simulators(machine({ deployment: { minimum: '15.0' } })).summary).toContain('(no runtime of that version to test the minimum)');
});

test('Simulator runtimes: none, none new enough, or none for the SDK of the selected Xcode are errors', () => {
	const runtimes = parse.simulatorRuntimes(fixture('simctl-runtimes.json'));
	const none = checks.simulators(machine({ runtimes: runtimes.filter((r: any) => !r.available) }));
	expect(none).toMatchObject({ status: 'error', summary: 'No iOS simulator runtime is installed' });
	expect(titles(none)).toEqual(['Download iOS Platform...']);
	const tooOld = checks.simulators(machine({ runtimes: runtimes.slice(0, 3), deployment: { minimum: '26.0' } }));
	expect(tooOld.summary).toBe('The project needs iOS 26.0 or later; the newest runtime is 18.4');
	const noSdkRuntime = checks.simulators(machine({ runtimes: runtimes.filter((r: any) => !r.version.startsWith('27.2')) }));
	expect(noSdkRuntime).toMatchObject({ status: 'error', summary: 'Xcode builds with the iOS 27.2 SDK, but the iOS 27.2 simulator runtime is not installed' });
	expect(checks.simulators(machine({ runtimes: undefined })).status).toBe('pending');
	expect(checks.simulators(machine({ runtimes: null }))).toMatchObject({ status: 'warning', summary: 'xcrun simctl did not list the runtimes' });
});

test('Disk space: thresholds from the settings, one row per volume, the lowest volume decides', () => {
	const one = parse.diskFree(fixture('df-one-volume.txt'));
	const result = checks.disk({ disk: [{ label: 'DerivedData', row: one[0] }, { label: 'the workspace', row: one[1] }] }, settings);
	expect(result.status).toBe('warning');
	expect(result.summary).toBe('18.5 GB free on the volume of DerivedData and the workspace, under 30 GB: a large build can fill it');
	expect(result.details).toEqual(['18.5 GB free of 995 GB on /System/Volumes/Data (DerivedData, the workspace)']);
	expect(titles(result)).toEqual(['Clean DerivedData Older Than 14 Days...']);
	expect(checks.disk({ disk: [{ label: 'DerivedData', row: one[0] }] }, { ...settings, warningGB: 15 }).status).toBe('ok');
	const two = parse.diskFree(fixture('df-two-volumes.txt'));
	const error = checks.disk({ disk: [{ label: 'DerivedData', row: two[1] }, { label: 'the workspace', row: two[0] }] }, settings);
	expect(error.status).toBe('error');
	expect(error.summary).toBe('7.4 GB free on the volume of DerivedData, under 10 GB: builds and simulators fail when it fills');
	expect(error.details).toHaveLength(2);
	expect(checks.worst([checks.xcode(machine()), error])).toBe(error);
	expect(checks.worst([result])).toBeUndefined();
});

test('DerivedData: total and project sizes, the old folders, and the clean actions', () => {
	const data = { location: '/dd', total: 128019132, project: { path: '/dd/App-aursaukzrcveircjuvtrjgbuncnx', exists: true, size: 9700000 }, old: { count: 31 } };
	const result = checks.derivedData({ derivedData: data }, settings);
	expect(result).toMatchObject({ status: 'ok', summary: '131 GB in all; this project 9.9 GB' });
	expect(titles(result)).toEqual(["Clean This Project's DerivedData...", 'Clean DerivedData Older Than 14 Days...', 'Reveal in Finder']);
	expect(result.details).toContain('31 project folders unused for 14 days or more');
	const fresh = checks.derivedData({ derivedData: { location: '/dd', project: { path: '/dd/App-x', exists: false }, old: { count: 0 } } }, settings);
	expect(fresh.summary).toBe('calculating... in all');
	expect(titles(fresh)).toEqual(['Reveal in Finder']);
	expect(checks.derivedData({ derivedData: { ...data, total: null } }, settings).summary).toStartWith('size unknown');
});

test('CocoaPods: in sync, out of sync, never installed, a changed Podfile and a broken bundle', () => {
	const podfile = fixture('Podfile.txt');
	const lock = fixture('Podfile.lock');
	const pods = { dir: '/w/ios', bundler: true, podfileLock: lock, manifestLock: fixture('Manifest.lock'), podfileSha1: sha1(podfile), tool: { ok: true, version: '1.16.2' } };
	expect(checks.cocoapods({ pods })).toMatchObject({ status: 'ok', summary: 'Pods match Podfile.lock, CocoaPods 1.16.2 from the bundle' });
	const stale = checks.cocoapods({ pods: { ...pods, manifestLock: fixture('Manifest-stale.lock') } });
	expect(stale.status).toBe('error');
	expect(stale.summary).toBe('Pods are out of sync with Podfile.lock (2 pods): the build stops at "Check Pods Manifest.lock"');
	expect(stale.details).toContain('Alamofire: Podfile.lock 5.9.0, Pods 5.8.1');
	expect(titles(stale)).toEqual(['Run bundle exec pod install']);
	expect(checks.cocoapods({ pods: { ...pods, manifestLock: undefined } }).summary).toContain('Pods/Manifest.lock is missing');
	expect(checks.cocoapods({ pods: { ...pods, podfileLock: undefined, bundler: false } })).toMatchObject({ status: 'error', summary: 'Podfile.lock is missing: pod install has not run' });
	expect(titles(checks.cocoapods({ pods: { ...pods, podfileLock: undefined, bundler: false } }))).toEqual(['Run pod install']);
	expect(checks.cocoapods({ pods: { ...pods, podfileSha1: sha1(podfile + "pod 'Kingfisher'\n") } })).toMatchObject({ status: 'warning', summary: 'The Podfile changed after the last pod install' });
	expect(checks.cocoapods({ pods: { ...pods, tool: { ok: true, version: '1.15.2' } } }).summary).toBe('Podfile.lock was written by CocoaPods 1.16.2, the bundle has 1.15.2');
	const broken = checks.cocoapods({ pods: { ...pods, tool: { ok: false, error: 'Could not find gem \'cocoapods (= 1.16.2)\' in locally installed gems.' } } });
	expect(broken).toMatchObject({ status: 'error', summary: 'bundle exec pod does not run: the gems in the Gemfile are not installed' });
	expect(titles(broken)).toEqual(['Run bundle install']);
	expect(titles(checks.cocoapods({ pods: { ...pods, bundler: false, tool: { ok: false, error: 'Not found' } } }))).toEqual(['Show Install Command']);
	expect(checks.cocoapods({})).toBeUndefined();
});

test('Swift packages: missing Package.resolved, unfetched pins, not built yet, resolved', () => {
	const pins = parse.packagePins(fixture('Package-v2.resolved'));
	const base = { kind: 'xcode', container: '/w/App.xcworkspace', resolvedPath: '/w/App.xcworkspace/xcshareddata/swiftpm/Package.resolved' };
	expect(checks.swiftPackages({ packages: { ...base, pins, checkouts: ['RxSwift', 'swift-log', 'TOCropViewController'] } })).toMatchObject({ status: 'ok', summary: '3 packages resolved' });
	const missing = checks.swiftPackages({ packages: { ...base, pins, checkouts: ['RxSwift'] } });
	expect(missing).toMatchObject({ status: 'warning', summary: '2 of 3 packages are not fetched' });
	expect(titles(missing)).toEqual(['Resolve Packages']);
	expect(checks.swiftPackages({ packages: { ...base, pins, checkouts: undefined } }).summary).toBe('3 pinned; fetched on the first build');
	expect(checks.swiftPackages({ packages: { ...base, pins: undefined } })).toMatchObject({ status: 'warning', summary: 'Package.resolved is missing: package versions are not pinned' });
	expect(checks.swiftPackages({})).toBeUndefined();
});

test('Git: LFS without git-lfs is an error, pointers left in the checkout a warning', () => {
	const dirs = parse.gitDirs(fixture('git-rev-parse-main.txt'));
	const missing = checks.git({ git: { dirs, lfsUsed: parse.usesLfs(fixture('gitattributes-lfs.txt')), lfsInstalled: false } });
	expect(missing.status).toBe('error');
	expect(missing.actions[0].args).toEqual(['brew install git-lfs && git lfs install']);
	const pointers = checks.git({ git: { dirs, lfsUsed: true, lfsInstalled: true, pointers: parse.lfsPointers(fixture('lfs-ls-files.txt')) } });
	expect(pointers).toMatchObject({ status: 'warning', summary: '2 LFS files are pointers: their content is not downloaded' });
	expect(titles(pointers)).toEqual(['Run git lfs pull']);
	expect(checks.git({ git: { dirs, lfsUsed: false } })).toMatchObject({ status: 'ok', summary: 'No Git LFS files' });
	expect(checks.git({ git: undefined })).toBeUndefined();
});

test('Worktree: hidden in the main checkout; missing files offer Set Up Worktree; nothing configured offers the setting', () => {
	const here = '/Users/dev/src/App-feature';
	const main = '/Users/dev/src/App';
	expect(checks.worktree({ worktree: { linked: false } })).toBeUndefined();
	const steps = { copies: [{ from: `${main}/Frameworks/opencv2.xcframework`, to: `${here}/Frameworks/opencv2.xcframework` }], present: [], commands: ['bundle exec pod install'], invalid: [] };
	const missing = checks.worktree({ worktree: { linked: true, main, here, steps } });
	expect(missing).toMatchObject({ status: 'warning', summary: '1 file the build needs is missing in this worktree: Frameworks/opencv2.xcframework' });
	expect(titles(missing)).toEqual(['Set Up Worktree...']);
	const empty = checks.worktree({ worktree: { linked: true, main, here, steps: { copies: [], present: [], commands: [], invalid: [] } } });
	expect(empty.status).toBe('ok');
	expect(titles(empty)).toEqual(['Configure Worktree Setup']);
	const done = checks.worktree({ worktree: { linked: true, main, here, steps: { ...steps, copies: [], present: steps.copies } } });
	expect(done).toMatchObject({ status: 'ok', summary: 'Set up: every listed file is present' });
	expect(checks.worktree({ worktree: { linked: true, main: undefined } }).summary).toBe('Linked worktree of a bare repository');
});

test('evaluate lists the checks that apply, in order', () => {
	const results = checks.evaluate({ ...machine(), disk: undefined, derivedData: undefined }, settings);
	expect(results.map((r: any) => r.id)).toEqual(['xcode', 'clt', 'simulators', 'disk', 'derivedData']);
	expect(results.filter((r: any) => r.status === 'pending').map((r: any) => r.id)).toEqual(['disk', 'derivedData']);
});
