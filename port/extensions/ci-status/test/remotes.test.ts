import { expect, test } from 'bun:test';
const { parseRemoteUrl, parseGitConfig, chooseRepository, repoArg } = require('../lib/remotes');

test('remote URLs on GitHub parse in https, ssh and scp form', () => {
	const repo = { host: 'github.com', owner: 'example-org', name: 'widgets' };
	for (const url of [
		'https://github.com/example-org/widgets.git',
		'https://github.com/example-org/widgets',
		'https://user@github.com/example-org/widgets.git/',
		'https://www.github.com/example-org/widgets',
		'git@github.com:example-org/widgets.git',
		'ssh://git@github.com/example-org/widgets.git',
		'ssh://git@ssh.github.com:443/example-org/widgets.git',
	]) {
		expect([url, parseRemoteUrl(url)]).toEqual([url, repo]);
	}
});

test('a remote that is not on a GitHub host, or not owner/name, is none', () => {
	for (const url of ['https://gitlab.com/example-org/widgets.git', 'git@example.com:example-org/widgets.git', 'https://github.com/example-org', 'https://github.com/a/b/c', '/srv/git/widgets.git', 'https://github.com/../x']) {
		expect([url, parseRemoteUrl(url)]).toEqual([url, undefined]);
	}
	expect(parseRemoteUrl('git@git.example.com:team/widgets.git', ['github.com', 'git.example.com'])).toEqual({ host: 'git.example.com', owner: 'team', name: 'widgets' });
});

const config = `remote.origin.url https://github.com/someone/widgets.git
remote.origin.fetch +refs/heads/*:refs/remotes/origin/*
remote.upstream.url git@github.com:example-org/widgets.git
remote.upstream.fetch +refs/heads/*:refs/remotes/upstream/*
remote.my.mirror.url https://gitlab.com/someone/widgets.git
`;

test('git config lists each remote once with its URL and gh mark, names with dots included', () => {
	expect(parseGitConfig(config)).toEqual([
		{ name: 'origin', url: 'https://github.com/someone/widgets.git', resolved: undefined },
		{ name: 'upstream', url: 'git@github.com:example-org/widgets.git', resolved: undefined },
		{ name: 'my.mirror', url: 'https://gitlab.com/someone/widgets.git', resolved: undefined },
	]);
	expect(parseGitConfig('')).toEqual([]);
});

test('the remote gh repo set-default marked wins over origin', () => {
	const remotes = parseGitConfig(`${config}remote.upstream.gh-resolved base\n`);
	expect(chooseRepository(remotes)).toMatchObject({ kind: 'chosen', reason: 'gh-default', repo: { remote: 'upstream', owner: 'example-org', name: 'widgets' } });
	// gh writes owner/name when the default is the parent of the remote's repository.
	const parent = parseGitConfig(`${config}remote.origin.gh-resolved example-org/widgets\n`);
	expect(chooseRepository(parent)).toMatchObject({ kind: 'chosen', reason: 'gh-default', repo: { remote: 'origin', owner: 'example-org', name: 'widgets' } });
});

test('without gh default origin is chosen, else the only GitHub remote, else the user is asked', () => {
	expect(chooseRepository(parseGitConfig(config))).toMatchObject({ kind: 'chosen', reason: 'origin', repo: { owner: 'someone' } });
	const noOrigin = parseGitConfig(config.replaceAll('remote.origin.', 'remote.fork.'));
	const ask = chooseRepository(noOrigin);
	expect(ask.kind).toBe('ask');
	expect(ask.candidates.map((repo: any) => repo.remote)).toEqual(['fork', 'upstream']);
	expect(chooseRepository(noOrigin, { picked: 'example-org/widgets' })).toMatchObject({ kind: 'chosen', reason: 'picked', repo: { remote: 'upstream' } });
	expect(chooseRepository(parseGitConfig('remote.mine.url git@github.com:someone/widgets.git\n'))).toMatchObject({ kind: 'chosen', reason: 'only' });
});

test('a pick the user made wins until its remote is gone', () => {
	const remotes = parseGitConfig(`${config}remote.origin.gh-resolved base\n`);
	expect(chooseRepository(remotes, { picked: 'example-org/widgets' })).toMatchObject({ reason: 'picked', repo: { remote: 'upstream' } });
	expect(chooseRepository(remotes, { picked: 'gone/away' })).toMatchObject({ reason: 'gh-default', repo: { remote: 'origin' } });
});

test('a folder with no remote on GitHub has nothing to show', () => {
	expect(chooseRepository(parseGitConfig('remote.origin.url https://gitlab.com/someone/widgets.git\n'))).toEqual({ kind: 'none' });
	expect(chooseRepository([])).toEqual({ kind: 'none' });
});

test('gh gets the host only for GitHub Enterprise', () => {
	expect(repoArg({ host: 'github.com', owner: 'a', name: 'b' })).toBe('a/b');
	expect(repoArg({ host: 'git.example.com', owner: 'a', name: 'b' })).toBe('git.example.com/a/b');
});

test('a workspace cannot name the hosts or the program that get the token of gh', () => {
	// gh sends GH_ENTERPRISE_TOKEN to whatever Enterprise host it is given.
	const { properties } = require('../package.json').contributes.configuration;
	expect([properties['rscode.ciStatus.enterpriseHosts'].scope, properties['rscode.ciStatus.ghPath'].scope]).toEqual(['machine', 'machine']);
});
