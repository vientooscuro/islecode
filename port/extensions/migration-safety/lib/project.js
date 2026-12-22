'use strict';
// What the project's own files say about a migration: the tool, the dialect, whether it runs in a transaction.

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');

const LIMIT = 256 * 1024;
const JDBC = /jdbc:(postgresql|mysql|mariadb|sqlite):/i;

/** The real path of `file` when it is a regular file that does not lead out of `root`. */
async function regular(root, file) {
	try {
		const [real, base] = await Promise.all([fs.realpath(file), fs.realpath(root)]);
		const relative = path.relative(base, real);
		if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) return undefined;
		return (await fs.stat(real)).isFile() ? real : undefined;
	} catch {
		return undefined;
	}
}

async function read(root, file) {
	const real = await regular(root, file);
	if (!real) return undefined;
	let handle;
	try {
		// Non-blocking, so a path swapped for a pipe cannot hang the host.
		handle = await fs.open(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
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

/** sqlx and its database feature, from the lines of its dependency. */
function cargo(text) {
	const lines = text.split('\n');
	const at = lines.findIndex(line => /^[ \t]*sqlx[ \t]*[=.]/.test(line) || /^\[(?:[\w-]+\.)?dependencies\.sqlx\]/.test(line));
	if (at < 0) return {};
	let end = at + 1;
	while (end < lines.length && !lines[end].startsWith('[') && lines[end].trim()) end++;
	return { sqlx: true, dialect: dialectName(/"(postgres|mysql|sqlite)"/.exec(lines.slice(at, end).join('\n'))?.[1]) };
}

/** Each config file a folder may hold, and what it says. */
const CONFIGS = [
	['migration_lock.toml', text => ({ dialect: dialectName(/^[ \t]*provider[ \t]*=[ \t]*"(\w+)"/m.exec(text)?.[1]) })],
	['schema.prisma', text => ({ dialect: dialectName(/datasource\s+\w+\s*\{[^{}]*?provider\s*=\s*"(\w+)"/.exec(text)?.[1]) })],
	['meta/_journal.json', text => ({ drizzle: true, dialect: dialectName(/"dialect"\s*:\s*"(\w+)"/.exec(text)?.[1]) })],
	...['flyway.conf', 'flyway.toml', 'liquibase.properties', 'application.properties', 'application.yml', 'application.yaml']
		.map(name => [name, text => ({ dialect: dialectName(JDBC.exec(text)?.[1]) })]),
	['Cargo.toml', cargo],
	['supabase/config.toml', () => ({ dialect: 'postgresql' })],
	// Only the scheme of the URL is looked at; the rest is never kept.
	['.env', text => ({ dialect: dialectName(/^[ \t]*(?:export[ \t]+)?DATABASE_URL[ \t]*=[ \t]*["']?(\w+)(?:\+\w+)?:/m.exec(text)?.[1]) })],
];

/** `{ dialect?, sqlx?, drizzle? }` from the files between `dir` and `root`; the nearest one wins. */
async function facts(root, dir, cache) {
	const key = `${root}\n${dir}`;
	const cached = cache?.get(key);
	if (cached && Date.now() - cached.at < 10000) return cached.value;
	const value = {};
	for (let current = dir; ; current = path.dirname(current)) {
		const found = await Promise.all(CONFIGS.map(async ([name, say]) => {
			const text = await read(root, path.join(current, name));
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
const scriptOutsideTransaction = async (root, file) => /^[ \t]*executeInTransaction[ \t]*=[ \t]*false/m.test(await read(root, `${file}.conf`) ?? '');

module.exports = { facts, read, regular, scriptOutsideTransaction, dialectName };
