'use strict';
// The session logs of the repository: those whose working directory is it or one of its worktrees, including
// worktrees that were removed since, and their subagents.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { check } = require('./scan');

const UUID = /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/;

// Bun's os.homedir() does not follow a HOME changed inside the process, so tests pass the home.
const logHomes = (env = process.env, home = os.homedir()) => ({
	claude: path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'projects'),
	codex: env.CODEX_HOME || path.join(home, '.codex'),
});

const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

// Claude Code names a project folder after its directory, and cuts a long name.
const projectName = dir => dir.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200);

// Where linked worktrees are kept by habit: a removed one is still recognised there.
function worktreeHomes(roots) {
	const main = roots[0];
	const homes = new Set([`${main}-worktrees`, path.join(main, '.claude', 'worktrees'), path.join(main, '.worktrees')]);
	for (const root of roots.slice(1)) {
		if (/worktrees$/i.test(path.dirname(root))) {
			homes.add(path.dirname(root));
		}
	}
	return [...homes];
}

// The repository root a working directory belongs to, or undefined when it is another project's.
function rootOf(cwd, repository) {
	const root = repository.roots.filter(root => inside(cwd, root)).sort((a, b) => b.length - a.length)[0];
	if (root) {
		return root;
	}
	for (const home of repository.homes) {
		if (inside(cwd, home) && cwd !== home) {
			const gone = path.join(home, path.relative(home, cwd).split(path.sep)[0]);
			if (!fs.existsSync(gone)) {
				return gone;
			}
		}
	}
	return undefined;
}

async function head(file, bytes) {
	let handle;
	try {
		handle = await fs.promises.open(file, 'r');
		const buffer = Buffer.allocUnsafe(bytes);
		const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
		return buffer.toString('utf8', 0, bytesRead);
	} catch {
		return '';
	} finally {
		await handle?.close();
	}
}

const jsonString = (text, key) => {
	const found = new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`).exec(text);
	try {
		return found ? JSON.parse(`"${found[1]}"`) : undefined;
	} catch {
		return undefined;
	}
};

const list = dir => fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);

async function jsonlUnder(dir, depth, out) {
	for (const entry of await list(dir)) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory() && depth > 0) {
			await jsonlUnder(full, depth - 1, out);
		} else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
			out.push(full);
		}
	}
	return out;
}

// When the session began, or 0: nothing in it is older.
const startOf = text => Date.parse(jsonString(text, 'timestamp') ?? '') || 0;

async function claudeHead(file) {
	for (const bytes of [64 * 1024, 1024 * 1024]) {
		const text = await head(file, bytes);
		const cwd = jsonString(text, 'cwd');
		if (cwd) {
			return { cwd, moved: jsonString(text, 'relocatedCwd'), start: startOf(text) };
		}
	}
	return undefined;
}

async function claudeSessions(home, repository, cache, token) {
	const names = [...repository.roots, ...repository.homes].map(projectName);
	const sessions = [];
	for (const entry of await list(home)) {
		if (!entry.isDirectory() || !names.some(name => entry.name === name || entry.name.startsWith(`${name}-`))) {
			continue;
		}
		const dir = path.join(home, entry.name);
		for (const child of await list(dir)) {
			check(token);
			if (!child.isFile() || !child.name.endsWith('.jsonl')) {
				continue;
			}
			const file = path.join(dir, child.name);
			const id = child.name.slice(0, -6);
			const info = cache.get(file) ?? (await claudeHead(file));
			if (!info) {
				continue;
			}
			cache.set(file, info);
			const root = rootOf(info.cwd, repository) ?? (info.moved && rootOf(info.moved, repository));
			if (!root) {
				continue;
			}
			const session = { provider: 'claude', file, id, cwd: info.cwd, root, start: info.start };
			sessions.push(session);
			for (const agent of await jsonlUnder(path.join(dir, id, 'subagents'), 3, [])) {
				const own = cache.get(agent) ?? (await claudeHead(agent));
				if (own) {
					cache.set(agent, own);
					sessions.push({ provider: 'claude', file: agent, id, cwd: own.cwd, root: rootOf(own.cwd, repository) ?? root, start: own.start, agent: true, parent: file });
				}
			}
		}
	}
	return sessions;
}

// The first record holds the base instructions, so it can be long.
async function codexHead(file) {
	let text = '';
	let end = -1;
	for (const bytes of [32 * 1024, 256 * 1024]) {
		text = await head(file, bytes);
		end = text.indexOf('\n');
		if (end >= 0 || text.length < bytes / 4) {
			break;
		}
	}
	const meta = end < 0 ? text : text.slice(0, end);
	if (!meta.includes('"session_meta"')) {
		return undefined;
	}
	return {
		cwd: jsonString(meta, 'cwd'),
		remote: jsonString(meta, 'repository_url'),
		start: startOf(meta),
		parentId: jsonString(meta, 'parent_thread_id'),
		agent: meta.includes('"thread_source":"subagent"') || meta.includes('"subagent":'),
		firstOrdinal: Number(/"subagent_history_start_ordinal":(\d+)/.exec(meta)?.[1]) || 0,
	};
}

async function codexSessions(home, repository, cache, token) {
	const files = await jsonlUnder(path.join(home, 'sessions'), 3, []);
	await jsonlUnder(path.join(home, 'archived_sessions'), 0, files);
	const sessions = [];
	const byId = new Map();
	for (const file of files) {
		check(token);
		const id = UUID.exec(file)?.[1];
		if (!id) {
			continue;
		}
		byId.set(id, file);
		let info = cache.get(file);
		if (!info) {
			info = await codexHead(file);
			if (info) {
				cache.set(file, info);
			}
		}
		if (!info?.cwd) {
			continue;
		}
		// A removed worktree anywhere else is recognised by the remote it was cloned from.
		const root = rootOf(info.cwd, repository) ?? (info.remote && repository.remotes.includes(info.remote) && !fs.existsSync(info.cwd) ? info.cwd : undefined);
		if (root) {
			sessions.push({ provider: 'codex', file, id, cwd: info.cwd, root, start: info.start, agent: info.agent, parentId: info.parentId, firstOrdinal: info.firstOrdinal });
		}
	}
	for (const session of sessions) {
		session.parent = session.parentId && byId.get(session.parentId);
	}
	return sessions;
}

// Every session of the repository with its size and last write, newest first.
async function findSessions(repository, homes, cache, token) {
	const all = [...(await claudeSessions(homes.claude, repository, cache, token)), ...(await codexSessions(homes.codex, repository, cache, token))];
	const stats = await Promise.all(all.map(session => fs.promises.stat(session.file).catch(() => undefined)));
	return all
		.map((session, i) => (stats[i] ? Object.assign(session, { stat: stats[i] }) : undefined))
		.filter(Boolean)
		.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
}

module.exports = { findSessions, logHomes, projectName, rootOf, worktreeHomes };
