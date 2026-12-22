'use strict';
// What the public registries and OSV know of a package. Sends names and versions only, and runs only when asked.

const USER_AGENT = 'IsleCode';
const MAX_BODY = 40 * 1024 * 1024;
const DAY = 86_400_000;
const NEW_DAYS = 90;
const STALE_DAYS = 730;

const HOSTS = {
	npm: 'https://registry.npmjs.org',
	cargo: 'https://crates.io',
	python: 'https://pypi.org',
	go: 'https://proxy.golang.org',
	ruby: 'https://rubygems.org',
	php: 'https://packagist.org',
	osv: 'https://api.osv.dev',
};
const OSV_ECOSYSTEM = { npm: 'npm', cargo: 'crates.io', python: 'PyPI', go: 'Go', ruby: 'RubyGems', php: 'Packagist', swift: 'SwiftURL' };

const slashed = name => name.split('/').map(encodeURIComponent).join('/');
/** The module proxy writes an upper case letter as `!` and the lower case one. */
const goPath = text => slashed(text.replace(/[A-Z]/g, letter => `!${letter.toLowerCase()}`));

/** The page a person reads about a package, or undefined. */
function registryPage(item) {
	const name = slashed(item.name);
	if (item.source !== 'registry' || item.ecosystem === 'swift') {
		return /^https:\/\//.test(item.url ?? '') ? item.url : undefined;
	}
	return {
		npm: `https://www.npmjs.com/package/${name}`,
		cargo: `https://crates.io/crates/${name}`,
		python: `https://pypi.org/project/${name}/`,
		go: `https://pkg.go.dev/${name}`,
		ruby: `https://rubygems.org/gems/${name}`,
		php: `https://packagist.org/packages/${name}`,
	}[item.ecosystem];
}

const osvName = item => (item.ecosystem === 'swift' ? (item.url ?? '').replace(/^https:\/\//, '').replace(/\.git$/, '') : item.name);
const osvVersion = item => item.version && (item.ecosystem === 'go' ? `v${item.version}` : item.version);

function createClient({ hosts = HOSTS, fetch = globalThis.fetch, concurrency = 4, spacing = { cargo: 1000 }, timeout = 20_000, now = () => Date.now() } = {}) {
	const cache = new Map();
	const nextSlot = {};
	let active = 0;
	const waiting = [];

	const sleep = (ms, signal) =>
		new Promise((resolve, reject) => {
			if (signal?.aborted) {
				return reject(signal.reason);
			}
			const timer = setTimeout(resolve, ms);
			signal?.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true });
		});

	async function body(response) {
		const chunks = [];
		let size = 0;
		for await (const chunk of response.body ?? []) {
			size += chunk.length;
			if (size > MAX_BODY) {
				throw new Error('the answer is too large');
			}
			chunks.push(chunk);
		}
		return Buffer.concat(chunks).toString('utf8');
	}

	async function send(service, url, { signal, post, text }) {
		if (spacing[service]) {
			const at = Math.max(now(), nextSlot[service] ?? 0);
			nextSlot[service] = at + spacing[service];
			await sleep(at - now(), signal);
		}
		for (let attempt = 0; ; attempt++) {
			const limit = AbortSignal.timeout(timeout);
			const response = await fetch(url, {
				method: post ? 'POST' : 'GET',
				body: post && JSON.stringify(post),
				headers: { 'user-agent': USER_AGENT, accept: 'application/json', ...(post && { 'content-type': 'application/json' }) },
				signal: signal ? AbortSignal.any([signal, limit]) : limit,
			});
			if (response.status === 429 && attempt === 0) {
				await response.body?.cancel();
				const after = Number(response.headers.get('retry-after'));
				await sleep(Math.min(after >= 0 ? after : 2, 10) * 1000, signal);
				continue;
			}
			if (response.status === 404 || response.status === 410) {
				await response.body?.cancel();
				return null;
			}
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(response.status === 429 ? 'rate limited' : `HTTP ${response.status}`);
			}
			const answer = await body(response);
			return text ? answer : JSON.parse(answer);
		}
	}

	/** JSON of a URL, null when there is nothing there. `pick` keeps what is cached small. */
	async function request(service, url, options, pick = value => value) {
		const key = options.post ? `${url} ${JSON.stringify(options.post)}` : url;
		if (cache.has(key)) {
			return cache.get(key);
		}
		while (active >= concurrency) {
			await new Promise(resolve => waiting.push(resolve));
		}
		active++;
		try {
			options.signal?.throwIfAborted();
			const answer = await send(service, url, options);
			const picked = answer === null ? null : pick(answer);
			if (cache.size >= 500) {
				cache.clear();
			}
			cache.set(key, picked);
			return picked;
		} finally {
			active--;
			waiting.shift()?.();
		}
	}

	const dates = list => {
		const sorted = list.filter(Boolean).map(value => Date.parse(value)).filter(Number.isFinite).sort((a, b) => a - b);
		return { created: sorted[0], latest: sorted[sorted.length - 1] };
	};

	// Each returns { exists, created, latest, downloads?, per?, deprecated?, yanked?, versionMissing? }.
	const registries = {
		async npm(item, signal) {
			const name = item.name.startsWith('@') ? `@${encodeURIComponent(item.name.slice(1))}` : encodeURIComponent(item.name);
			const info = await request('npm', `${hosts.npm}/${name}`, { signal }, doc => ({
				created: Date.parse(doc.time?.created),
				latest: Date.parse(doc.time?.[doc['dist-tags']?.latest] ?? doc.time?.modified),
				versions: new Map(Object.entries(doc.versions ?? {}).map(([version, value]) => [version, value.deprecated])),
				unpublished: Boolean(doc.time?.unpublished),
				latestVersion: doc['dist-tags']?.latest,
			}));
			if (!info || info.unpublished) {
				return { exists: false };
			}
			// Weekly downloads come with the search result of the name; without them the check goes on.
			const downloads = await request('npm', `${hosts.npm}/-/v1/search?text=${encodeURIComponent(item.name)}&size=10`, { signal }, found =>
				found.objects?.find(object => object.package?.name === item.name)?.downloads?.weekly,
			).catch(() => undefined);
			const version = item.version;
			return {
				exists: true,
				created: info.created,
				latest: info.latest,
				downloads: downloads ?? undefined,
				per: 'week',
				deprecated: info.versions.get(version) ?? info.versions.get(info.latestVersion),
				versionMissing: Boolean(version && info.versions.size && !info.versions.has(version) && /^\d+\.\d+\.\d+/.test(version) && item.fromLock),
			};
		},
		async cargo(item, signal) {
			const info = await request('cargo', `${hosts.cargo}/api/v1/crates/${encodeURIComponent(item.name)}`, { signal }, doc => ({
				created: Date.parse(doc.crate?.created_at),
				latest: Date.parse(doc.crate?.updated_at),
				downloads: doc.crate?.recent_downloads,
				yanked: new Set((doc.versions ?? []).filter(version => version.yanked).map(version => version.num)),
			}));
			return info ? { exists: true, created: info.created, latest: info.latest, downloads: info.downloads ?? undefined, per: '90 days', yanked: info.yanked.has(item.version) } : { exists: false };
		},
		async python(item, signal) {
			const info = await request('python', `${hosts.python}/pypi/${encodeURIComponent(item.name)}/json`, { signal }, doc => {
				const releases = Object.entries(doc.releases ?? {});
				return {
					...dates(releases.flatMap(([, files]) => files.map(file => file.upload_time_iso_8601))),
					yanked: new Set(releases.filter(([, files]) => files.length && files.every(file => file.yanked)).map(([version]) => version)),
					inactive: (doc.info?.classifiers ?? []).includes('Development Status :: 7 - Inactive'),
				};
			});
			return info ? { exists: true, created: info.created, latest: info.latest, yanked: info.yanked.has(item.version), deprecated: info.inactive ? 'Marked inactive by its authors.' : undefined } : { exists: false };
		},
		async go(item, signal) {
			const base = `${hosts.go}/${goPath(item.name)}`;
			const latest = await request('go', `${base}/@latest`, { signal });
			if (!latest) {
				return { exists: false };
			}
			const list = (await request('go', `${base}/@v/list`, { signal, text: true })) ?? '';
			const order = (a, b) => a.localeCompare(b, 'en', { numeric: true });
			const first = list.split('\n').filter(Boolean).sort(order)[0];
			const oldest = first && (await request('go', `${base}/@v/${goPath(first)}.info`, { signal }));
			const mod = await request('go', `${base}/@v/${goPath(latest.Version)}.mod`, { signal, text: true });
			return {
				exists: true,
				created: Date.parse(oldest?.Time ?? latest.Time),
				latest: Date.parse(latest.Time),
				deprecated: /\/\/\s*Deprecated:\s*(.*)/.exec(mod ?? '')?.[1],
			};
		},
		async ruby(item, signal) {
			const info = await request('ruby', `${hosts.ruby}/api/v1/versions/${encodeURIComponent(item.name)}.json`, { signal }, list => ({
				...dates(list.map(version => version.created_at)),
				versions: new Set(list.map(version => version.number)),
			}));
			return info ? { exists: true, created: info.created, latest: info.latest, versionMissing: Boolean(item.fromLock && !info.versions.has(item.version)) } : { exists: false };
		},
		async php(item, signal) {
			const info = await request('php', `${hosts.php}/packages/${slashed(item.name.toLowerCase())}.json`, { signal }, doc => ({
				created: Date.parse(doc.package?.time),
				latest: dates(Object.entries(doc.package?.versions ?? {}).filter(([name]) => !name.startsWith('dev-')).map(([, version]) => version.time)).latest,
				downloads: doc.package?.downloads?.monthly,
				abandoned: doc.package?.abandoned,
			}));
			if (!info) {
				return { exists: false };
			}
			const replacement = typeof info.abandoned === 'string' ? ` Its authors suggest ${info.abandoned}.` : '';
			return { exists: true, created: info.created, latest: info.latest, downloads: info.downloads, per: 'month', deprecated: info.abandoned ? `Abandoned.${replacement}` : undefined };
		},
	};

	async function vulnerabilities(item, signal) {
		const name = osvName(item);
		const version = item.resolved === false ? undefined : osvVersion(item);
		const answer = await request('osv', `${hosts.osv}/v1/query`, { signal, post: { package: { name, ecosystem: OSV_ECOSYSTEM[item.ecosystem] }, ...(version && { version }) } });
		const found = (answer?.vulns ?? []).slice(0, 200).map(vuln => ({
			id: String(vuln.id),
			summary: String(vuln.summary ?? vuln.details ?? '').split('\n')[0].slice(0, 200),
			severity: String(vuln.id).startsWith('MAL-') ? 'MALICIOUS' : String(vuln.database_specific?.severity ?? 'UNKNOWN').toUpperCase(),
			fixed: (vuln.affected ?? [])
				.filter(affected => !affected.package?.name || affected.package.name.toLowerCase() === name.toLowerCase())
				.flatMap(affected => affected.ranges ?? [])
				.flatMap(range => range.events ?? [])
				.map(event => event.fixed)
				.filter(fixed => fixed && !/^[0-9a-f]{40}$/.test(fixed))
				.pop(),
		}));
		// Without the installed version, old advisories say nothing; a malicious name still does.
		return (version ? found : found.filter(vuln => vuln.severity === 'MALICIOUS')).slice(0, 50);
	}

	/** Facts of one added or changed package; a part that failed is said, the rest stays. */
	async function check(item, signal) {
		const errors = [];
		const part = promise =>
			promise.catch(error => {
				signal?.throwIfAborted();
				errors.push(error.message);
				return undefined;
			});
		const [info, vulns] = await Promise.all([part(registries[item.ecosystem]?.(item, signal) ?? Promise.resolve(undefined)), part(vulnerabilities(item, signal))]);
		return { info, vulns, errors, at: now() };
	}

	/** Known advisories of many packages in one request: the ids, keyed by the item's index. */
	async function batch(items, signal) {
		const out = [];
		for (let i = 0; i < items.length && i < 3000; i += 500) {
			const queries = items.slice(i, i + 500).map(item => ({ package: { name: osvName(item), ecosystem: OSV_ECOSYSTEM[item.ecosystem] }, ...(item.version && { version: osvVersion(item) }) }));
			const answer = await request('osv', `${hosts.osv}/v1/querybatch`, { signal, post: { queries } });
			(answer?.results ?? []).forEach((result, j) => (out[i + j] = (result.vulns ?? []).map(vuln => String(vuln.id))));
		}
		return out;
	}

	return { check, batch, vulnerabilities };
}

const day = time => new Date(time).toISOString().slice(0, 10);
const SEVERITY_WEIGHT = { MALICIOUS: 100, CRITICAL: 85, HIGH: 80, MODERATE: 50, MEDIUM: 50, LOW: 35, UNKNOWN: 55 };

/** The findings of one answer of `check`. */
function onlineFindings(item, result, now = Date.now()) {
	const out = [];
	const add = (kind, weight, title, detail, id) => out.push({ kind, weight, title, detail, id });
	const { info, vulns = [], errors = [] } = result;
	if (info?.exists === false) {
		add('missing', 95, 'Not found in the registry', `${item.name} is not published. An invented name can be registered by anyone later.`);
	} else if (info) {
		if (info.versionMissing) {
			add('version', 75, `Version ${item.version} is not in the registry`, 'It was removed, or never published.');
		}
		if (info.yanked) {
			add('yanked', 70, `Version ${item.version} was yanked`, 'Its authors withdrew this release.');
		}
		if (now - info.created < NEW_DAYS * DAY) {
			add('new', 60, `First published ${day(info.created)}`, `The package is less than ${NEW_DAYS} days old.`);
		}
		if (info.deprecated) {
			add('deprecated', 45, 'Deprecated', String(info.deprecated).slice(0, 300));
		}
		if (info.downloads !== undefined && info.downloads < (info.per === 'week' ? 100 : 500)) {
			add('downloads', 40, `${info.downloads} downloads in the last ${info.per}`, 'Few others use it.');
		}
		if (now - info.latest > STALE_DAYS * DAY) {
			add('stale', 30, `No release since ${day(info.latest)}`, 'It may be abandoned.');
		}
	}
	for (const vuln of vulns) {
		const malicious = vuln.severity === 'MALICIOUS';
		const title = malicious ? `Reported as malicious (${vuln.id})` : `${vuln.severity === 'UNKNOWN' ? 'Known' : vuln.severity[0] + vuln.severity.slice(1).toLowerCase()} vulnerability ${vuln.id}`;
		add('vulnerability', SEVERITY_WEIGHT[vuln.severity] ?? 55, title, `${vuln.summary}${vuln.fixed ? ` Fixed in ${vuln.fixed}.` : ' No fixed version is listed.'}`, vuln.id);
	}
	if (errors.length) {
		add('unchecked', 1, 'Not fully checked online', [...new Set(errors)].join(', '));
	}
	return out;
}

/** One line of what the registry said, for the hover and the tree. */
function onlineFacts(result) {
	const info = result?.info;
	if (!info?.exists) {
		return undefined;
	}
	const facts = [];
	if (Number.isFinite(info.created)) {
		facts.push(`first published ${day(info.created)}`);
	}
	if (Number.isFinite(info.latest)) {
		facts.push(`last release ${day(info.latest)}`);
	}
	if (info.downloads !== undefined) {
		facts.push(`${info.downloads.toLocaleString('en-US')} downloads in the last ${info.per}`);
	}
	return facts.join(', ') || undefined;
}

module.exports = { createClient, onlineFindings, onlineFacts, registryPage, HOSTS };
