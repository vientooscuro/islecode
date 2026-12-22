'use strict';
// What the project's own files say about a migration: the tool, the dialect, whether it runs in a transaction.

const fs = require('node:fs/promises');
const path = require('node:path');

const LIMIT = 256 * 1024;
const JDBC = /jdbc:(postgresql|mysql|mariadb|sqlite):/i;

async function read(file) {
	let handle;
	try {
		handle = await fs.open(file, 'r');
		const buffer = Buffer.alloc(Math.min((await handle.stat()).size, LIMIT));
		await handle.read(buffer, 0, buffer.length, 0);
		return buffer.toString('utf8');
	} catch {
		return undefined;
	} finally {
		await handle?.close();
	}
}

function dialectName(word) {
	const w = word?.toLowerCase();
	return w === 'postgres' || w === 'postgresql' || w === 'pg' || w === 'cockroachdb' ? 'postgresql'
		: w === 'mysql' ? 'mysql' : w === 'mariadb' ? 'mariadb' : w === 'sqlite' || w === 'sqlite3' || w === 'turso' || w === 'd1' ? 'sqlite' : undefined;
}

/** Each config file a folder may hold, and what it says. */
const CONFIGS = [
	['migration_lock.toml', text => ({ dialect: dialectName(/^\s*provider\s*=\s*"(\w+)"/m.exec(text)?.[1]) })],
	['schema.prisma', text => ({ dialect: dialectName(/datasource\s+\w+\s*\{[^}]*?provider\s*=\s*"(\w+)"/.exec(text)?.[1]) })],
	['meta/_journal.json', text => ({ drizzle: true, dialect: dialectName(/"dialect"\s*:\s*"(\w+)"/.exec(text)?.[1]) })],
	...['flyway.conf', 'flyway.toml', 'liquibase.properties', 'application.properties', 'application.yml', 'application.yaml']
		.map(name => [name, text => ({ dialect: dialectName(JDBC.exec(text)?.[1]) })]),
	['Cargo.toml', text => {
		const sqlx = /^\s*sqlx\s*[=.]|^\[(?:[\w-]+\.)?dependencies\.sqlx\]/m.test(text);
		const features = sqlx ? /sqlx[^\n]*(?:\n[^[\n][^\n]*)*/.exec(text)?.[0] : undefined;
		return { sqlx: sqlx || undefined, dialect: dialectName(/"(postgres|mysql|sqlite)"/.exec(features ?? '')?.[1]) };
	}],
	['supabase/config.toml', () => ({ dialect: 'postgresql' })],
	// Only the scheme of the URL is looked at; the rest is never kept.
	['.env', text => ({ dialect: dialectName(/^\s*(?:export\s+)?DATABASE_URL\s*=\s*["']?(\w+)(?:\+\w+)?:/m.exec(text)?.[1]) })],
];

/** `{ dialect?, sqlx?, drizzle? }` from the files between `dir` and `root`; the nearest one wins. */
async function facts(root, dir, cache) {
	const key = `${root}\n${dir}`;
	const cached = cache?.get(key);
	if (cached && Date.now() - cached.at < 10000) return cached.value;
	const value = {};
	for (let current = dir; ; current = path.dirname(current)) {
		const found = await Promise.all(CONFIGS.map(async ([name, say]) => {
			const text = await read(path.join(current, name));
			return text === undefined ? undefined : say(text);
		}));
		for (const fact of found) for (const [name, said] of Object.entries(fact ?? {})) if (said !== undefined) value[name] ??= said;
		if (current === root || current === path.dirname(current) || !current.startsWith(root)) break;
	}
	const folder = /(?:^|[/\\])(postgres|postgresql|mysql|mariadb|sqlite)(?=[/\\]|$)/i.exec(path.relative(root, dir))?.[1];
	value.dialect ??= dialectName(folder);
	cache?.set(key, { at: Date.now(), value });
	return value;
}

/** Flyway's per-script configuration file. */
const scriptOutsideTransaction = async file => /^\s*executeInTransaction\s*=\s*false/m.test(await read(`${file}.conf`) ?? '');

module.exports = { facts, read, scriptOutsideTransaction, dialectName };
