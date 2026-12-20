'use strict';
// The app's UserDefaults: one domain per preferences file in Library/Preferences of its data container and of each
// app group container, addressed by the file's path. A domain is read and written only through `defaults` inside the
// simulator (lib/simctl.js): cfprefsd keeps its own copy, writes the file seconds later and overwrites a file changed
// behind its back. The file's mtime only tells the poll when to read again.
const { join } = require('node:path');
const { parseXml } = require('./plist');
const { failure } = require('./exec');

/**
 * The preferences files of an app, as { id, label, domain, path, container }: the app's own domain first, then its
 * other suites, then each app group's files. `readdir` is fs.promises.readdir.
 */
async function listDomains(app, readdir) {
	const containers = [];
	if (app.data) containers.push({ id: 'data', label: 'App', root: app.data, own: app.bundleId });
	for (const group of app.groups ?? []) containers.push({ id: `group:${group.id}`, label: group.id, root: group.path, own: group.id });
	const domains = [];
	for (const container of containers) {
		const folder = join(container.root, 'Library', 'Preferences');
		let names = [];
		try {
			names = (await readdir(folder)).filter(name => name.endsWith('.plist') && !name.startsWith('.'));
		} catch {}
		const own = `${container.own}.plist`;
		// The container's own domain is listed even before its file exists, so a first key can be added.
		if (!names.includes(own)) names.push(own);
		names.sort((a, b) => (a === own ? -1 : b === own ? 1 : a.localeCompare(b)));
		for (const name of names) {
			const domain = name.slice(0, -'.plist'.length);
			domains.push({ id: `${container.id}/${domain}`, label: container.id === 'data' ? domain : `${container.label} \u203a ${domain}`, domain, path: join(folder, name), container: container.id });
		}
	}
	return domains;
}

/** The top-level entries of a preferences file's value, as { key, value }. */
function entriesOf(value) {
	if (value?.t !== 'dict') throw new Error('The preferences file does not hold a dictionary');
	return value.v.map(([key, item]) => ({ key, value: item }));
}

/**
 * Reads a preferences domain as cfprefsd holds it (`defaults export` in the simulator), which is ahead of the file
 * until cfprefsd flushes it: { entries } or { entries: [], missing: true } when there is no such domain yet.
 */
async function readDomain(path, { simctl, udid }) {
	let xml;
	try {
		xml = await simctl.defaultsExport(udid, path);
	} catch (error) {
		if (/does not exist|not found/i.test(error.message)) return { entries: [], missing: true };
		throw error;
	}
	return { entries: entriesOf(parseXml(xml)) };
}

/** Reads a preferences file itself (plutil in a child), for a snapshot's copy that no simulator holds. */
async function readFile(path, capture) {
	const result = await capture('plutil', ['-convert', 'xml1', '-o', '-', '--', path], { timeoutMs: 15000 });
	if (result.code !== 0) throw new Error(failure(result));
	if (result.truncated) throw new Error('The preferences file is larger than App State reads');
	return { entries: entriesOf(parseXml(result.stdout)) };
}

/**
 * Marks what changed since `previous` (a Map of key → serialized value, or undefined on the first read): `mark` is
 * 'added' or 'changed'; `removed` lists the keys that went. Returns the Map for the next read.
 */
function diffEntries(previous, entries) {
	const next = new Map();
	for (const entry of entries) {
		const text = JSON.stringify(entry.value);
		next.set(entry.key, text);
		if (!previous) continue;
		if (!previous.has(entry.key)) entry.mark = 'added';
		else if (previous.get(entry.key) !== text) entry.mark = 'changed';
	}
	const removed = previous ? [...previous.keys()].filter(key => !next.has(key)) : [];
	return { snapshot: next, removed };
}

/**
 * The value at `path` (keys and indexes from a top-level key) replaced by `replacement`, or removed when it is
 * undefined; returns the new top-level value. A nested edit rewrites the whole top-level key, as defaults writes keys.
 */
function replaceAt(top, path, replacement) {
	if (!path.length) return replacement;
	const [step, ...rest] = path;
	if (top.t === 'array' && Number.isInteger(step) && step >= 0 && step < top.v.length) {
		const items = [...top.v];
		if (!rest.length && replacement === undefined) items.splice(step, 1);
		else items[step] = replaceAt(items[step], rest, replacement);
		return { t: 'array', v: items };
	}
	if (top.t === 'dict' && typeof step === 'string') {
		const index = top.v.findIndex(([key]) => key === step);
		if (index === -1) throw new Error(`No key "${step}"`);
		const pairs = [...top.v];
		if (!rest.length && replacement === undefined) pairs.splice(index, 1);
		else pairs[index] = [step, replaceAt(pairs[index][1], rest, replacement)];
		return { t: 'dict', v: pairs };
	}
	throw new Error('The value changed; refresh and try again');
}

module.exports = { listDomains, entriesOf, readDomain, readFile, diffEntries, replaceAt };
