import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const worktree = require('../lib/worktree');
const parse = require('../lib/parse');

const main = '/Users/dev/src/App';
const here = '/Users/dev/src/App-feature';

test('the main checkout of a linked worktree is the first listed one, none for a bare repository', () => {
	const list = parse.worktrees(readFileSync(join(import.meta.dir, 'fixtures/git-worktree-list.txt'), 'utf8'));
	expect(worktree.mainCheckout(list)).toBe(main);
	expect(worktree.mainCheckout(parse.worktrees('worktree /srv/App.git\nbare\n\nworktree /srv/App-a\nbranch refs/heads/a\n'))).toBeUndefined();
});

test('the setup copies the missing targets from the main checkout, never over a present one, then runs the commands', () => {
	const present = new Set([`${main}/Frameworks/opencv2.xcframework`, `${main}/Config/Secrets.xcconfig`, `${here}/Config/Secrets.xcconfig`, `${main}/App/GoogleService-Info.plist`]);
	const entries = [
		{ copy: 'Frameworks/opencv2.xcframework' },
		{ copy: 'Config/Secrets.xcconfig' },
		{ copy: 'App/GoogleService-Info.plist', to: 'App/Config/GoogleService-Info.plist' },
		{ run: 'bundle exec pod install' },
		{ run: '  ' },
	];
	const steps = worktree.plan(entries, { main, here, exists: (file: string) => present.has(file) });
	expect(steps.copies).toEqual([
		{ from: `${main}/Frameworks/opencv2.xcframework`, to: `${here}/Frameworks/opencv2.xcframework` },
		{ from: `${main}/App/GoogleService-Info.plist`, to: `${here}/App/Config/GoogleService-Info.plist` },
	]);
	expect(steps.present).toEqual([{ from: `${main}/Config/Secrets.xcconfig`, to: `${here}/Config/Secrets.xcconfig` }]);
	expect(steps.commands).toEqual(['bundle exec pod install']);
	expect(steps.invalid).toHaveLength(1);
	expect(worktree.pathsToCheck(entries, { main, here })).toContain(`${here}/App/Config/GoogleService-Info.plist`);
});

test('an entry that leaves either checkout, is absolute, or whose source is missing cannot be used', () => {
	const steps = worktree.plan([{ copy: '../Other/file' }, { copy: '/etc/hosts' }, { copy: 'ok', to: '../../escape' }, { copy: 'Missing.xcframework' }, 'text', null], { main, here, exists: () => false });
	expect(steps.copies).toEqual([]);
	expect(steps.invalid.map((item: any) => item.reason)).toEqual([
		expect.stringContaining('relative'), expect.stringContaining('relative'), expect.stringContaining('relative'),
		'Missing.xcframework is missing in the main checkout', expect.stringContaining('relative'), expect.stringContaining('relative'),
	]);
	expect(worktree.plan(undefined, { main, here, exists: () => false })).toEqual({ copies: [], commands: [], present: [], invalid: [] });
});
