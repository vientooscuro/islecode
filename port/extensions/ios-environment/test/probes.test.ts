import { afterEach, beforeEach, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { Probes, containersFrom, primaryContainer } = require('../lib/probes');
const { capture } = require('../lib/exec');
const checks = require('../lib/checks');
const derived = require('../lib/derived-data');

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8');
const settings = { warningGB: 30, errorGB: 10, olderThanDays: 14 };
const DAY = 24 * 60 * 60 * 1000;
let tmp: string, root: string, dd: string, calls: string[], outputs: Map<string, any>, setup: any[];

function probes(overrides: any = {}) {
	const files = () => [join(root, 'App.xcodeproj/project.pbxproj'), join(root, 'App.xcworkspace/contents.xcworkspacedata'), join(root, 'App.xcodeproj/project.xcworkspace/contents.xcworkspacedata'), join(root, 'Podfile')];
	return new Probes({
		capture: async (file: string, args: string[], options: any) => {
			const key = [file, ...args].join(' ');
			calls.push(key);
			const found = [...outputs.entries()].find(([prefix]) => key === prefix || key.startsWith(prefix + ' '));
			const output = typeof found?.[1] === 'function' ? await found[1](options) : found?.[1];
			return { code: 0, stdout: '', stderr: '', ...output };
		},
		fs: require('node:fs/promises'),
		findFiles: async () => files(),
		...overrides,
	}, () => ({ root, env: {}, configuredXcodeApp: '', xcodeExtension: true, worktreeSetup: setup, olderThanDays: 14 }));
}

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), 'env-probes-'));
	root = join(tmp, 'App');
	dd = join(tmp, 'DerivedData');
	calls = [];
	setup = [];
	for (const dir of ['App.xcodeproj/project.xcworkspace', 'App.xcworkspace/xcshareddata/swiftpm', 'Pods']) mkdirSync(join(root, dir), { recursive: true });
	writeFileSync(join(root, 'Podfile'), fixture('Podfile.txt'));
	writeFileSync(join(root, 'Podfile.lock'), fixture('Podfile.lock'));
	writeFileSync(join(root, 'Pods/Manifest.lock'), fixture('Manifest-stale.lock'));
	writeFileSync(join(root, 'Gemfile'), fixture('Gemfile.txt'));
	writeFileSync(join(root, 'App.xcworkspace/xcshareddata/swiftpm/Package.resolved'), fixture('Package-v2.resolved'));
	const project = derived.projectFolder(join(root, 'App.xcworkspace'), dd);
	mkdirSync(join(project, 'SourcePackages/checkouts/RxSwift'), { recursive: true });
	const old = join(dd, 'Old-ajlzpquabccrwodigsisckvwdqaj');
	mkdirSync(old, { recursive: true });
	utimesSync(old, new Date(Date.now() - 40 * DAY), new Date(Date.now() - 40 * DAY));
	outputs = new Map<string, any>([
		['/usr/bin/xcode-select -p', { stdout: '/Applications/Xcode.app/Contents/Developer\n' }],
		['/usr/bin/xcodebuild -version', { stdout: fixture('xcodebuild-version.txt') }],
		['/usr/bin/xcodebuild -showsdks -json', { stdout: fixture('showsdks.json') }],
		['/usr/sbin/pkgutil', { stdout: fixture('pkgutil-clt.txt') }],
		['/usr/bin/sw_vers', { stdout: '27.2.1\n' }],
		['/usr/bin/xcrun simctl list runtimes -j', { stdout: fixture('simctl-runtimes.json') }],
		['/usr/bin/defaults read com.apple.dt.Xcode IDECustomDerivedDataLocation', { stdout: `${dd}\n` }],
		['/bin/df', { stdout: fixture('df-two-volumes.txt') }],
		[`/usr/bin/du -sk ${dd}`, (options: any) => ({ stdout: `${options.signal ? 128019132 : 0}\t${dd}\n` })],
		['/usr/bin/du -sk', { stdout: `9700000\t${project}\n` }],
		['/usr/bin/grep', { stdout: fixture('pbxproj-grep.txt') }],
		['bundle exec pod --version', { stdout: '1.16.2\n' }],
		['git rev-parse', { stdout: fixture('git-rev-parse-main.txt') }],
	]);
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

test('containers: a workspace before a project, never the project inner workspace', () => {
	const found = containersFrom(['/w/App.xcodeproj/project.pbxproj', '/w/App.xcodeproj/project.xcworkspace/contents.xcworkspacedata', '/w/App.xcworkspace/contents.xcworkspacedata', '/w/Pods/Pods.xcodeproj/project.pbxproj']);
	expect(found.sort()).toEqual(['/w/App.xcodeproj', '/w/App.xcworkspace', '/w/Pods/Pods.xcodeproj']);
	expect(primaryContainer(found)).toBe('/w/App.xcworkspace');
	expect(primaryContainer(found, '/w/App.xcodeproj')).toBe('/w/App.xcodeproj');
});

test('a gathering of recorded output gives every verdict, updating the view as each probe lands', async () => {
	let updates = 0;
	const facts = await probes().gather({ onUpdate: () => updates++ });
	expect(updates).toBeGreaterThan(8);
	const results = Object.fromEntries(checks.evaluate(facts, settings).map((r: any) => [r.id, r]));
	expect(Object.keys(results)).toEqual(['xcode', 'clt', 'simulators', 'disk', 'derivedData', 'cocoapods', 'packages', 'git']);
	expect(results.xcode.status).toBe('ok');
	expect(results.clt.status).toBe('warning');
	expect(results.simulators.summary).toBe('iOS 17.0 to 27.3; deployment target 15.0 (no runtime of that version to test the minimum)');
	expect(results.disk.status).toBe('error');
	expect(results.derivedData.summary).toBe('131 GB in all; this project 9.9 GB');
	expect(results.derivedData.details).toContain('1 project folder unused for 14 days or more');
	expect(results.cocoapods.summary).toContain('out of sync');
	expect(results.packages.summary).toBe('2 of 3 packages are not fetched');
	expect(results.git.summary).toBe('No Git LFS files');
	expect(calls).toContain(`/bin/df -kP ${dd} ${root}`);
	expect(calls.filter(call => call.startsWith('/usr/bin/grep'))).toHaveLength(1);
	expect(facts.derivedData.entries.map((e: any) => e.name).sort()).toEqual([derived.projectFolder(join(root, 'App.xcworkspace'), dd).split('/').pop(), 'Old-ajlzpquabccrwodigsisckvwdqaj'].sort());
});

test('results are cached for their TTL; Refresh forces them; a computation in flight is joined, not repeated', async () => {
	const p = probes();
	await p.gather();
	const count = (prefix: string) => calls.filter(call => call === prefix || call.startsWith(prefix + ' ')).length;
	await p.gather();
	expect(count('/usr/bin/xcodebuild -version')).toBe(1);
	expect(count(`/usr/bin/du -sk ${dd}`)).toBe(1);
	await p.gather({ force: true });
	expect(count('/usr/bin/xcodebuild -version')).toBe(2);
	let release: () => void = () => {};
	outputs.set(`/usr/bin/du -sk ${dd}`, () => new Promise(resolve => (release = () => resolve({ stdout: `1\t${dd}\n` }))));
	const first = p.gather({ force: true });
	await Bun.sleep(20);
	const second = p.gather({ force: true });
	await Bun.sleep(20);
	release();
	expect(await first).toBeUndefined();
	expect((await second).derivedData.total).toBe(1);
	expect(count(`/usr/bin/du -sk ${dd}`)).toBe(3);
});

test('invalidating sizes kills the du in flight and drops the cache', async () => {
	let signal: AbortSignal | undefined;
	outputs.set(`/usr/bin/du -sk ${dd}`, (options: any) => new Promise(resolve => {
		signal = options.signal;
		options.signal.addEventListener('abort', () => resolve({ code: null, aborted: true }));
	}));
	const p = probes();
	const pending = p.gather();
	await Bun.sleep(20);
	p.invalidate('du:');
	expect(signal?.aborted).toBe(true);
	const facts = await pending;
	expect(facts.derivedData.total).toBeNull();
	p.dispose();
});

test('a linked worktree is detected and its setup planned from the setting', async () => {
	const main = join(tmp, 'Main');
	mkdirSync(join(main, 'Frameworks/opencv2.xcframework'), { recursive: true });
	writeFileSync(join(main, 'Frameworks/opencv2.xcframework/Info.plist'), '');
	cpSync(join(main, 'Frameworks'), join(main, 'Vendor'), { recursive: true });
	mkdirSync(join(root, 'Vendor/opencv2.xcframework'), { recursive: true });
	setup = [{ copy: 'Frameworks/opencv2.xcframework' }, { copy: 'Vendor/opencv2.xcframework' }, { run: 'bundle exec pod install' }];
	outputs.set('git rev-parse', { stdout: `${main}/.git/worktrees/App\n${main}/.git\n${root}\n` });
	outputs.set('git worktree list --porcelain', { stdout: `worktree ${main}\nHEAD 1\nbranch refs/heads/main\n\nworktree ${root}\nHEAD 2\nbranch refs/heads/feature\n` });
	const facts = await probes().gather();
	expect(facts.worktree.main).toBe(main);
	expect(facts.worktree.steps.copies).toEqual([{ from: join(main, 'Frameworks/opencv2.xcframework'), to: join(root, 'Frameworks/opencv2.xcframework') }]);
	expect(facts.worktree.steps.present).toHaveLength(1);
	const result = checks.worktree(facts);
	expect(result.status).toBe('warning');
	expect(result.actions[0].command).toBe('rscode.environment.setUpWorktree');
});

test('git LFS: installed or not, and its pointers', async () => {
	writeFileSync(join(root, '.gitattributes'), fixture('gitattributes-lfs.txt'));
	outputs.set('git rev-parse', { stdout: `${root}/.git\n${root}/.git\n${root}\n` });
	outputs.set('git lfs version', { code: 1, stderr: "git: 'lfs' is not a git command." });
	expect(checks.git(await probes().gather()).status).toBe('error');
	outputs.set('git lfs version', { stdout: 'git-lfs/3.6.1 (GitHub; darwin arm64; go 1.24.1)\n' });
	outputs.set('git lfs ls-files', { stdout: fixture('lfs-ls-files.txt') });
	expect(checks.git(await probes().gather()).summary).toBe('2 LFS files are pointers: their content is not downloaded');
});

test('a Gemfile alone activates only an Apple project', async () => {
	const plain = probes({ findFiles: async () => [] });
	writeFileSync(join(root, 'Gemfile'), "gem 'rails'\n");
	expect((await plain.gather()).relevant).toBe(false);
	writeFileSync(join(root, 'Gemfile'), "gem 'fastlane'\n");
	expect((await probes({ findFiles: async () => [] }).gather()).relevant).toBe(true);
});

test('exec: a timeout kills the child, a signal aborts it, a missing tool is reported, output is captured', async () => {
	const started = Date.now();
	const slow = await capture('/bin/sleep', ['5'], { timeoutMs: 100 });
	expect(slow).toMatchObject({ code: null, timedOut: true });
	expect(Date.now() - started).toBeLessThan(2000);
	const controller = new AbortController();
	const aborted = capture('/bin/sleep', ['5'], { signal: controller.signal });
	controller.abort();
	expect(await aborted).toMatchObject({ code: null, aborted: true });
	expect(await capture('/nonexistent/tool', [])).toMatchObject({ code: null, missing: true });
	expect(await capture('/bin/sh', ['-c', 'echo out; echo err >&2; exit 3'])).toMatchObject({ code: 3, stdout: 'out\n', stderr: 'err\n' });
});
