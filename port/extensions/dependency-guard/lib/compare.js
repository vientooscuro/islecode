'use strict';
// What a project gained between the base and the working tree, and what is worth a look in it. Pure.
const path = require('path');
const { typoOf } = require('./typo');
const { PURPOSES } = require('./purposes');
const { normalize, ecosystemOf, clean } = require('./manifests');

/** Findings at least this heavy get a squiggle and count in the badge. */
const SERIOUS = 55;

const finding = (kind, weight, title, detail) => ({ kind, weight, title, detail });

/** `1.2.3` of a requirement or a resolved version. */
const firstVersion = text => /\d[\d.]*(?:[-+]?[A-Za-z][\w.-]*)?/.exec(text ?? '')?.[0];

/** The part of a version that breaks callers when it changes: below 1.0 that is the minor. */
function majorOf(version) {
	const [major, minor = '0'] = String(version).replace(/^[^\d]*/, '').split(/[.+-]/);
	return major === '' ? undefined : Number(major) === 0 ? `0.${Number(minor) || 0}` : `${Number(major)}`;
}

function isExact(ecosystem, dep) {
	const spec = dep.spec.trim();
	if (ecosystem === 'python') {
		return dep.poetry ? /^(==)?\d[\w.+-]*$/.test(spec) : /^===?[^,*]+$/.test(spec);
	}
	if (ecosystem === 'cargo') {
		return /^=\s*\d/.test(spec);
	}
	if (ecosystem === 'swift') {
		return Boolean(dep.exact);
	}
	return /^=?\s*v?\d+\.\d+(\.\d+)?([-+][\w.+-]*)?$/.test(spec);
}

const isOpen = (ecosystem, dep) => Boolean(dep.moving) || /^(\*|latest|x)?$/i.test(dep.spec.trim()) || (ecosystem !== 'cargo' && /^>=?[^,<|]*$/.test(dep.spec.trim()));

/** Whether a local path of a manifest points out of the repository. */
function leavesRepository(dir, target) {
	const relative = target.replace(/^(file|link|portal):/, '');
	return path.posix.isAbsolute(relative) || path.posix.normalize(path.posix.join(dir, relative)).startsWith('..');
}

/** A lockfile entry served from a host that is neither public nor one the person configured. */
function hostFinding(entry, hosts) {
	const unknown = entry?.hosts?.find(host => !hosts.has(host));
	return unknown === undefined ? undefined : { ...finding('host', 65, 'Unlisted host', entry.url ?? unknown), id: unknown };
}

function sourceFinding(dep, entry, dir, hosts) {
	const source = dep.source !== 'registry' ? dep.source : entry?.source;
	const url = dep.url ?? entry?.url ?? dep.spec;
	if (source === 'git') {
		return finding('source', 60, 'From git', url);
	}
	if (source === 'url') {
		return finding('source', 65, 'From a URL', url);
	}
	if (source === 'path') {
		const target = dep.path ?? (dep.source === 'path' ? dep.spec : '');
		return target && leavesRepository(dir, target) ? finding('source', 60, 'Path outside repository', target) : undefined;
	}
	return hostFinding(entry, hosts);
}

/** Where a package comes from: the kind, and what tells two places of that kind apart. */
function origin(dep, entry) {
	const source = dep && dep.source !== 'registry' ? dep.source : entry?.source ?? 'registry';
	// A registry's tarball URL changes with every version, its host does not.
	const place = source === 'private' ? entry.hosts.join(' ') || entry.url : source === 'registry' ? '' : [dep?.url ?? dep?.path, entry?.url].filter(Boolean).join(' ');
	return { source, place: clean(place ?? '') };
}

const named = from => (from.source === 'registry' ? 'the public registry' : from.place || from.source);

/** What changed about where an existing package comes from, and whether it started to run a script. */
function changeFindings(before, after, baseLock, lock, baseEntry, entry) {
	const out = [];
	// Without both sides of the lockfile only the manifest can be compared.
	const locked = baseEntry && entry;
	const was = origin(before, locked ? baseEntry : undefined);
	const is = origin(after, locked ? entry : undefined);
	if (was.source !== is.source || was.place !== is.place) {
		const weight = is.source === 'registry' ? 25 : 65;
		out.push({ ...finding('source-changed', weight, 'Source changed', `Was ${named(was)}, now ${named(is)}.`), id: `${is.source} ${is.place}` });
	}
	if (locked && entry.installScript && !baseEntry.installScript && baseLock.recordsScripts && lock.recordsScripts) {
		out.push(finding('install-script', 55, 'New install script', 'It ran no script when installed before.'));
	}
	return out;
}

function offlineFindings({ ecosystem, dep, entry, dir, others, pins, lock, baseLock, hosts }) {
	const out = [];
	const local = dep.source === 'path' || dep.source === 'workspace' || entry?.source === 'path';
	if (!local) {
		const near = dep.source === 'git' && ecosystem !== 'go' ? undefined : typoOf(ecosystem, dep.name);
		if (near) {
			out.push(finding('typo', 90, `Typo of ${near}?`, `One edit away from the well-known package ${near}. Check that this is the one that was meant.`));
		}
	}
	if (entry?.installScript) {
		out.push(finding('install-script', 55, 'Install script', 'The lockfile says it runs a script when installed.'));
	}
	const source = sourceFinding(dep, entry, dir, hosts);
	if (source) {
		out.push(source);
	}
	if (!local && dep.source === 'registry' && dep.moving) {
		out.push(finding('unpinned', 30, `Follows a ${dep.moving}`, `${dep.name} is not held to a released version.`));
	} else if (!local && dep.source === 'registry' && pins.total >= 3 && pins.exact / pins.total >= 0.8 && !isExact(ecosystem, dep)) {
		out.push(finding('unpinned', 30, 'Not pinned', `The project pins: ${pins.exact} of ${pins.total} other dependencies name an exact version, this one says ${dep.spec || 'nothing'}.`));
	} else if (!local && dep.source === 'registry' && isOpen(ecosystem, dep) && !(ecosystem === 'python' && !dep.spec && pins.versioned === 0)) {
		out.push(finding('unpinned', 15, 'Any version', `The requirement is ${dep.spec || 'empty'}.`));
	}
	const job = PURPOSES[ecosystem]?.get(normalize(ecosystem, dep.name));
	if (job) {
		const rival = others.find(other => other.key !== dep.key && PURPOSES[ecosystem].get(other.key) === job);
		if (rival) {
			out.push(finding('duplicate', 25, `Duplicates ${rival.name}`, `The project already has ${rival.name} for ${job}.`));
		}
	}
	// pip and Go name their versions in the manifest; everywhere else the lockfile has to know the name.
	if (lock && dep.source !== 'workspace' && !entry && !(ecosystem === 'swift' && dep.source === 'path')) {
		out.push(finding('lockfile', 20, 'Not in lockfile', baseLock ? 'The lockfile was not updated with this dependency.' : 'The lockfile does not list it.'));
	}
	return out;
}

/**
 * One manifest of one project. `sides.base`, `.head` and `.work` are each `{ deps, lock }`: the parsed manifest and the
 * parsed lockfile, undefined where the file is not there.
 */
function compareProject({ kind, file, lockFile, sides, hosts = new Set() }) {
	const ecosystem = ecosystemOf(kind);
	const dir = path.posix.dirname(file);
	const { base = {}, head = {}, work = {} } = sides;
	const direct = deps => (deps ?? []).filter(dep => !dep.indirect);
	const index = deps => new Map(direct(deps).map(dep => [dep.key, dep]));
	const before = index(base.deps);
	const committed = index(head.deps);
	const after = index(work.deps);

	const existing = [...after.values()].filter(dep => before.has(dep.key));
	const pinned = existing.filter(dep => dep.source === 'registry');
	const pins = {
		total: pinned.length,
		exact: pinned.filter(dep => isExact(ecosystem, dep)).length,
		versioned: pinned.filter(dep => dep.spec).length,
	};

	// The copy a manifest itself gets: the top one, else the only or newest one listed.
	const resolved = (lock, dep) => {
		const entry = lock?.get(dep.key);
		return entry && (entry.top || entry.versions[entry.versions.length - 1]);
	};
	const version = (lock, dep) => resolved(lock, dep) || (ecosystem === 'go' ? dep.spec.replace(/^v/, '') : firstVersion(dep.spec));

	const added = [];
	const major = [];
	for (const dep of after.values()) {
		const old = before.get(dep.key);
		const common = {
			ecosystem,
			kind,
			file,
			lockFile,
			name: dep.name,
			key: dep.key,
			spec: dep.spec,
			line: dep.line,
			section: dep.section,
			source: dep.source,
			url: dep.url ?? work.lock?.get(dep.key)?.url,
			registry: dep.registry,
			lockSource: work.lock?.get(dep.key)?.source,
			version: version(work.lock, dep),
			fromLock: Boolean(resolved(work.lock, dep)),
			// Whether that version is the one installed, not merely the least the requirement allows.
			resolved: ecosystem === 'go' || Boolean(resolved(work.lock, dep)) || isExact(ecosystem, dep),
			uncommitted: !committed.has(dep.key),
		};
		if (!old) {
			const entry = work.lock?.get(dep.key);
			added.push({
				...common,
				change: 'added',
				wasTransitive: Boolean(base.lock?.has(dep.key)),
				findings: offlineFindings({ ecosystem, dep, entry, dir, others: existing, pins, lock: work.lock, baseLock: base.lock, hosts }),
			});
			continue;
		}
		const from = version(base.lock, old);
		const to = common.version;
		const moved = ecosystem === 'go' && old.name !== dep.name;
		const isMajor = moved || Boolean(from && to && majorOf(from) !== majorOf(to));
		const entry = work.lock?.get(dep.key);
		const findings = changeFindings(old, dep, base.lock, work.lock, base.lock?.get(dep.key), entry);
		if (!isMajor && !findings.length) {
			continue;
		}
		if (findings.some(found => found.kind === 'source-changed')) {
			const source = sourceFinding(dep, entry, dir, hosts);
			if (source) {
				findings.push(source);
			}
		}
		const uncommitted =
			committed.get(dep.key)?.spec !== dep.spec ||
			resolved(head.lock, dep) !== resolved(work.lock, dep) ||
			changeFindings(committed.get(dep.key), dep, head.lock, work.lock, head.lock?.get(dep.key), entry).length > 0;
		major.push({ ...common, change: isMajor ? 'major' : 'changed', from, uncommitted, findings });
	}

	// Packages that came along. A lockfile that did not exist before lists everything, which says nothing.
	const transitive = [];
	const comparable = base.lock ?? (base.deps === undefined ? new Map() : undefined);
	if (work.lock && comparable) {
		for (const [key, entry] of work.lock) {
			if (after.has(key)) {
				continue;
			}
			const old = comparable.get(key);
			const changes = old ? changeFindings(undefined, undefined, base.lock, work.lock, old, entry) : [];
			if (old ? changes.length : entry.source !== 'path') {
				const host = hostFinding(entry, hosts);
				transitive.push({
					ecosystem, file, lockFile, name: entry.name, key,
					version: entry.versions[entry.versions.length - 1],
					installScript: entry.installScript, source: entry.source, url: entry.url,
					changed: Boolean(old),
					found: host ? [...changes, host] : changes,
				});
			}
		}
	}
	// go.mod is its own lockfile: its indirect requirements are the transitive ones.
	if (ecosystem === 'go') {
		const known = new Set((base.deps ?? []).map(dep => dep.key));
		for (const dep of work.deps ?? []) {
			if (dep.indirect && !known.has(dep.key)) {
				transitive.push({ ecosystem, file, name: dep.name, key: dep.key, version: dep.spec.replace(/^v/, ''), source: dep.source });
			}
		}
	}
	return { added, major, transitive };
}

/** Findings a transitive package deserves offline. */
function transitiveFindings(item) {
	const out = [...(item.found ?? [])];
	const near = item.source === 'registry' ? typoOf(item.ecosystem, item.name) : undefined;
	// Transitive names are chosen by publishers, not by the agent: a near name is a note, not an alarm.
	if (near) {
		out.push(finding('typo', 40, `Close to ${near}`, `${item.name} came with another package and is one edit from ${near}.`));
	}
	if (item.installScript && !item.changed) {
		out.push(finding('install-script', 55, 'Install script', 'The lockfile says it runs a script when installed.'));
	}
	if (item.source === 'git' || item.source === 'url') {
		out.push(finding('source', 60, item.source === 'git' ? 'From git' : 'From a URL', item.url ?? ''));
	}
	return out;
}

const weightOf = item => item.findings.reduce((most, found) => Math.max(most, found.weight), 0);

/** Heaviest first, then by name. */
const byWeight = (a, b) => weightOf(b) - weightOf(a) || a.name.localeCompare(b.name);

const ignoreKey = (item, found) => `${item.ecosystem}:${item.key}:${found.kind}${found.id ? `:${found.id}` : ''}`;

/** The model the view shows: ignored findings dropped, items and their findings ordered by weight. */
function arrange({ added, major, transitive }, ignored = new Set(), extra = () => []) {
	const prepare = (item, base) => ({
		...item,
		findings: [...base, ...extra(item)].filter(found => !ignored.has(ignoreKey(item, found))).sort((a, b) => b.weight - a.weight),
	});
	const lists = [added, major].map(list => list.map(item => prepare(item, item.findings)).sort(byWeight));
	return { added: lists[0], major: lists[1], transitive: transitive.map(item => prepare(item, transitiveFindings(item))).sort(byWeight) };
}

module.exports = { compareProject, arrange, ignoreKey, weightOf, majorOf, isExact, SERIOUS };
