'use strict';
// Which URLs are the public registries. Compared by the parsed host, never by a substring.

const PUBLIC = {
	npm: ['registry.npmjs.org', 'registry.yarnpkg.com'],
	cargo: ['index.crates.io', 'crates.io', 'static.crates.io'],
	python: ['pypi.org', 'pypi.python.org', 'files.pythonhosted.org'],
	ruby: ['rubygems.org'],
	// Packagist only indexes: the archives of its packages are served by the forge that holds them.
	php: ['packagist.org', 'repo.packagist.org', 'api.github.com', 'codeload.github.com', 'github.com', 'gitlab.com', 'bitbucket.org'],
	go: ['proxy.golang.org'],
};
const ANY = Object.entries(PUBLIC).flatMap(([ecosystem, hosts]) => (ecosystem === 'php' ? hosts.slice(0, 2) : hosts));

function parse(url) {
	try {
		return new URL(String(url).replace(/^(sparse|registry)\+/, ''));
	} catch {
		return undefined;
	}
}

/** The host a URL names, or '' for one that names none. */
const hostOf = url => parse(url)?.hostname ?? '';

/** Whether a URL is the public registry of an ecosystem, or of any one of them. Credentials or a port are not. */
function isPublic(url, ecosystem) {
	const parsed = parse(url);
	if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || parsed.port) {
		return false;
	}
	// The crates.io index as older lockfiles name it: one repository of GitHub, not the whole host.
	if (ecosystem !== 'php' && parsed.hostname === 'github.com' && parsed.pathname === '/rust-lang/crates.io-index') {
		return true;
	}
	return (ecosystem ? PUBLIC[ecosystem] : ANY).includes(parsed.hostname);
}

/** What a lockfile or manifest URL says about a package: nothing when it is the public registry. */
function registrySource(ecosystem, url) {
	if (!url || isPublic(url, ecosystem)) {
		return {};
	}
	const parsed = parse(url);
	// '' is never a configured host: credentials in a lockfile URL are not how a configured registry is named.
	return { source: 'private', url, host: parsed && !parsed.username && !parsed.password ? parsed.hostname : '' };
}

module.exports = { isPublic, hostOf, registrySource };
