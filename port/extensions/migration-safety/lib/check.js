'use strict';
// One migration with its neighbours: the folder's other files and, in a trusted workspace, git.

const fs = require('node:fs/promises');
const path = require('node:path');
const git = require('./git');
const { analyze } = require('./analyze');
const { scan, sniffDialect } = require('./tokenize');
const { parse } = require('./parse');
const { classify, compareVersions } = require('./conventions');
const { emptySchema, learnText } = require('./schema');
const { facts, read, scriptOutsideTransaction } = require('./project');

const MAX_SIBLINGS = 2000;
const MAX_HISTORY = 8 * 1024 * 1024;

const posix = p => p.split(path.sep).join('/');

async function identify(root, file, text, { globs = [], cache } = {}) {
	const known = await facts(root, path.dirname(file), cache);
	const info = classify(posix(path.relative(root, file)), text.slice(0, 2000), known, globs);
	return info && { info, known };
}

/** The other migrations of the folder. Prisma's versions are folder names, everything else's are file names. */
async function siblings(root, info, known, globs) {
	const group = path.join(root, info.group);
	let entries;
	try {
		entries = await fs.readdir(group, { withFileTypes: true });
	} catch {
		return [];
	}
	const prisma = info.tool === 'prisma';
	return entries.filter(e => prisma ? e.isDirectory() : e.isFile() && /\.sql$/i.test(e.name)).slice(0, MAX_SIBLINGS).map(e => {
		const file = path.join(group, e.name, prisma ? 'migration.sql' : '');
		const other = classify(posix(path.relative(root, file)), '', known, globs);
		return other && { ...other, file, direction: other.direction ?? 'up' };
	}).filter(Boolean);
}

const byVersion = (a, b) => compareVersions(a.version ?? '0', b.version ?? '0') || (a.name < b.name ? -1 : 1);

/** What the folder's first migrations are written in, when the file itself does not tell. */
async function folderDialect(root, others, cache, group) {
	const key = `dialect\n${group}`;
	if (cache?.has(key)) return cache.get(key).value;
	let value;
	for (const other of others.slice(0).sort(byVersion).slice(0, 10)) {
		value = sniffDialect(await read(root, other.file) ?? '');
		if (value) break;
	}
	if (value) cache?.set(key, { at: Date.now(), value });
	return value;
}

/** Whether another migration of the folder sets lock_timeout, newest first. */
async function usesLockTimeout(root, others, file, dialect, cache, group, signal) {
	const key = `timeout\n${group}`;
	let setters = cache?.get(key);
	if (!setters || Date.now() - setters.at >= 30000) {
		setters = { at: Date.now(), value: [] };
		let budget = MAX_HISTORY;
		// Two are enough to answer for any file, itself included.
		for (const other of others.slice(0).sort(byVersion).reverse()) {
			const body = await read(root, other.file);
			if (body === undefined) continue;
			if ((budget -= body.length) < 0 || signal?.aborted) break;
			if (!/lock_timeout/i.test(body)) continue;
			if (scan(body, dialect).statements.map(parse).some(op => op.op === 'set' && op.name === 'lock_timeout')) setters.value.push(other.file);
			if (setters.value.length > 1) break;
		}
		if (!signal?.aborted) cache?.set(key, setters);
	}
	return setters.value.some(other => other !== file);
}

/** Tables a file needs to exist already. */
function uses(statements) {
	const used = [];
	const own = new Set();
	for (const statement of statements) {
		const op = parse(statement);
		if (op.op === 'createTable') {
			own.add(op.table.base);
			for (const column of op.columns) if (column.references?.table) used.push({ name: column.references.table.base, statement });
			continue;
		}
		if (['alterTable', 'createIndex', 'insert', 'update'].includes(op.op) && op.table) used.push({ name: op.table.base, statement });
		for (const action of op.actions ?? []) {
			const referenced = action.constraint?.refTable ?? action.columns?.[0]?.references?.table;
			if (referenced) used.push({ name: referenced.base, statement });
		}
	}
	return used.filter(u => !own.has(u.name));
}

/** Findings that need the other files. They are about the whole file, so an allow comment anywhere covers them. */
async function crossFile({ root, file, text, info, known, others, statements, dialect, trusted, signal, cache }) {
	const found = [];
	const first = statements[0]?.tokens[0] ?? { start: 0, end: 0 };
	const report = (rule, severity, message, at = first) => found.push({ rule, severity, start: at.start, end: at.end, message });
	const direction = info.direction ?? 'up';
	const rest = others.filter(o => o.file !== file);
	// Prisma knows a migration by its folder's whole name.
	const same = info.version === undefined || info.tool === 'prisma' ? [] : rest.filter(o => o.version !== undefined && o.direction === direction && compareVersions(o.version, info.version) === 0);
	for (const other of same) report('duplicate-version', 'information', `Version ${info.version} is also used by ${other.name}.`);

	const pairName = direction === 'down' ? 'up' : 'down';
	const pair = info.version === undefined ? undefined : rest.find(o => o.direction === pairName && o.version !== undefined && compareVersions(o.version, info.version) === 0);
	const reversible = info.tool === 'golang-migrate' && /\.up\.sql$/i.test(info.name)
		|| info.tool === 'sqlx' && /\.up\.sql$/i.test(info.name)
		|| info.tool === 'flyway' && direction === 'up' && info.version !== undefined && others.some(o => o.direction === 'down');
	if (reversible && !pair) report('down-missing', 'information', 'This migration has no down migration beside it.');

	if (!trusted) return { found, pair };
	const cwd = path.dirname(file);
	const branch = await git.defaultBranch(cwd, signal);
	if (!branch) return { found, pair };
	const committed = await git.show(cwd, branch, path.basename(file), signal);
	if (committed !== undefined) {
		const normal = t => t.replace(/\r\n/g, '\n');
		if (normal(committed) !== normal(text)) report('edited-migration', 'information', `This migration is on ${branch} and differs from it. Databases that ran it will not run it again.`);
		return { found, pair };
	}

	const group = path.join(root, info.group);
	const onBranch = new Set(await git.list(group, branch, signal));
	const entry = o => info.tool === 'prisma' ? path.basename(path.dirname(o.file)) : path.basename(o.file);
	if (info.version !== undefined && direction === 'up') {
		const committedLater = rest.filter(o => onBranch.has(entry(o)) && o.direction === 'up' && o.version !== undefined && compareVersions(o.version, info.version) > 0).sort(byVersion).at(-1);
		if (committedLater) report('migration-order', 'information', `This new migration sorts before ${committedLater.name}, which is already on ${branch}.`);

		const later = rest.filter(o => !onBranch.has(entry(o)) && o.direction === 'up' && byVersion(o, info) > 0).slice(0, 20);
		const needed = later.length ? uses(statements) : [];
		for (const other of needed.length ? later : []) {
			const body = await read(root, other.file);
			if (body === undefined) continue;
			const creates = new Set(scan(body, dialect).statements.map(parse).filter(op => op.op === 'createTable' && !op.ifNotExists).map(op => op.table.base));
			const use = needed.find(u => creates.has(u.name));
			if (use) report('migration-order', 'warning', `${use.name} is created by ${other.name}, which runs after this file.`, use.statement.tokens[0]);
		}

		const names = info.tool === 'prisma' ? [] : await branchNames(group, info, branch, cache, signal);
		for (const [name, on] of names) {
			const theirs = classify(`${info.group}/${name}`, '', known);
			if (theirs?.version === undefined || theirs.direction === 'down' || compareVersions(theirs.version, info.version)) continue;
			if (rest.concat(info).some(o => entry({ file: o.file ?? file }) === name)) continue;
			report('duplicate-version', 'information', `${on} has ${name} with the same version ${info.version}.`);
		}
	}
	return { found, pair };
}

/** Migration names of the folder on the recent branches, each with the first branch that has it. */
async function branchNames(group, info, skip, cache, signal) {
	const key = `branches\n${group}`;
	const cached = cache?.get(key);
	if (cached && Date.now() - cached.at < 30000) return cached.value;
	const value = new Map();
	for (const ref of (await git.branches(group, signal)).filter(b => b !== skip)) {
		if (signal?.aborted) return value;
		for (const name of await git.list(group, ref, signal)) if (!value.has(name)) value.set(name, ref);
	}
	cache?.set(key, { at: Date.now(), value });
	return value;
}

/**
 * Checks the text of `file` inside the workspace folder `root`. Resolves to undefined when it is not a migration,
 * else to { findings, info, dialect }.
 */
async function check({ root, file, text, dialect: chosen, versions, globs, disabled = [], trusted = false, signal, cache }) {
	const identified = await identify(root, file, text, { globs, cache });
	if (!identified) return undefined;
	const { info, known } = identified;
	const others = await siblings(root, info, known, globs);
	const dialect = chosen && chosen !== 'auto' ? chosen
		: known.dialect ?? (info.tool === 'supabase' ? 'postgresql' : sniffDialect(text) ?? await folderDialect(root, others, cache, info.group));
	const statements = scan(text, dialect).statements;

	const schema = emptySchema();
	// Column types and NOT NULL proofs of earlier files matter only to type and nullability changes.
	if (/\b(?:type|modify|change|not\s+null)\b/i.test(text)) {
		let budget = MAX_HISTORY;
		for (const other of others.filter(o => o.file !== file && o.direction === 'up' && byVersion(o, info) < 0).sort(byVersion)) {
			const body = await read(root, other.file);
			if (body === undefined) continue;
			if ((budget -= body.length) < 0 || signal?.aborted) break;
			learnText(schema, body, dialect);
		}
	}

	const { found, pair } = await crossFile({ root, file, text, info, known: identified.known, others, statements, dialect, trusted, signal, cache });
	const up = info.direction === 'down' && pair ? await read(root, pair.file) : undefined;
	const findings = analyze({
		text, info, dialect, versions, schema,
		projectLockTimeout: dialect === 'postgresql' && await usesLockTimeout(root, others, file, dialect, cache, info.group, signal),
		outside: info.tool === 'flyway' && await scriptOutsideTransaction(root, file),
		pair: up === undefined ? undefined : scan(up, dialect).statements,
		extra: found,
	}).filter(f => !disabled.includes(f.rule));
	return { findings, info, dialect };
}

module.exports = { check, identify };
