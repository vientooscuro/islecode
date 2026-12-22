'use strict';
// Which GitHub repository a folder's CI belongs to, from `git config --get-regexp ^remote\.`: the user's pick, then
// the remote `gh repo set-default` marked (gh writes `remote.<name>.gh-resolved`), then origin, then the only one.

const GITHUB = 'github.com';

/** `{ host, owner, name }` of an https, ssh or scp-style URL on one of `hosts`, else undefined. */
function parseRemoteUrl(url, hosts = [GITHUB]) {
	let host;
	let path;
	const scheme = /^([a-z+]+):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.*)$/i.exec(url);
	if (scheme) {
		host = scheme[2];
		path = scheme[3];
		const ssh = /ssh/i.test(scheme[1]);
		if (ssh && host.toLowerCase() === 'ssh.github.com') {
			host = GITHUB;
		}
		if (!ssh && host.toLowerCase() === 'www.github.com') {
			host = GITHUB;
		}
	} else {
		const scp = /^(?:[^@/]+@)?([^/:]+):(.*)$/.exec(url);
		if (!scp) {
			return undefined;
		}
		host = scp[1];
		path = scp[2];
	}
	host = host.toLowerCase();
	if (!hosts.map(item => item.toLowerCase()).includes(host)) {
		return undefined;
	}
	const parts = path.replace(/(?<!\/)\/+$/, '').replace(/\.git$/, '').split('/');
	const segment = /^[A-Za-z0-9._-]+$/;
	if (parts.length !== 2 || !parts.every(part => segment.test(part) && part !== '.' && part !== '..')) {
		return undefined;
	}
	return { host, owner: parts[0], name: parts[1] };
}

/** The remotes of `git config --get-regexp ^remote\.` in order, each with its URL and gh's mark. */
function parseGitConfig(output) {
	const remotes = new Map();
	for (const line of output.split('\n')) {
		const match = /^remote\.(.+)\.(url|gh-resolved) (.*)$/.exec(line.trim());
		if (!match) {
			continue;
		}
		const [, name, key, value] = match;
		const remote = remotes.get(name) ?? { name, url: undefined, resolved: undefined };
		if (key === 'url' && remote.url === undefined) {
			remote.url = value;
		} else if (key === 'gh-resolved') {
			remote.resolved = value;
		}
		remotes.set(name, remote);
	}
	return [...remotes.values()];
}

/** The GitHub repositories the remotes name, one per remote. */
function githubRemotes(remotes, hosts) {
	return remotes.flatMap(remote => {
		const repo = remote.url && parseRemoteUrl(remote.url, hosts);
		return repo ? [{ remote: remote.name, resolved: remote.resolved, ...repo }] : [];
	});
}

const slug = repo => `${repo.owner}/${repo.name}`;
/** The `-R` argument of gh: `owner/name`, with the host for GitHub Enterprise. */
const repoArg = repo => (repo.host === GITHUB ? slug(repo) : `${repo.host}/${slug(repo)}`);

/**
 * `{ kind: 'none' }` without a GitHub remote, `{ kind: 'chosen', repo }`, or `{ kind: 'ask', candidates }` when
 * several remotes are on GitHub and nothing picks one. `picked` is the `owner/name` the user chose before.
 */
function chooseRepository(remotes, { hosts = [GITHUB], picked } = {}) {
	const candidates = githubRemotes(remotes, hosts);
	if (candidates.length === 0) {
		return { kind: 'none' };
	}
	const pick = picked && candidates.find(repo => slug(repo) === picked);
	if (pick) {
		return { kind: 'chosen', repo: pick, reason: 'picked' };
	}
	for (const repo of candidates) {
		if (repo.resolved === 'base') {
			return { kind: 'chosen', repo, reason: 'gh-default' };
		}
		// gh writes `owner/name` when the default is the parent of the remote's repository.
		const [owner, name] = (repo.resolved ?? '').split('/');
		if (owner && name) {
			return { kind: 'chosen', repo: { ...repo, owner, name }, reason: 'gh-default' };
		}
	}
	const origin = candidates.find(repo => repo.remote === 'origin');
	if (origin) {
		return { kind: 'chosen', repo: origin, reason: 'origin' };
	}
	if (candidates.length === 1) {
		return { kind: 'chosen', repo: candidates[0], reason: 'only' };
	}
	return { kind: 'ask', candidates };
}

module.exports = { GITHUB, parseRemoteUrl, parseGitConfig, githubRemotes, chooseRepository, slug, repoArg };
