'use strict';
// Which processes are development, whose they are, who started them and which of them are copies.

const { describe, APP } = require('./names');
const { maskCommand, plain } = require('./mask');

const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);

/** Parents of a process, nearest first, up to but without pid 1. */
function ancestors(table, pid) {
	const chain = [];
	const seen = new Set([pid]);
	for (let next = table.get(pid)?.ppid; next > 1 && !seen.has(next); next = table.get(next)?.ppid) {
		seen.add(next);
		const entry = table.get(next);
		if (!entry) {
			break;
		}
		chain.push(entry);
	}
	return chain;
}

/** The process itself, its ancestors, the rest of the app's bundle and pid 0 and 1 are never signalled. */
function protectedPids(table, self) {
	const guarded = new Set([0, 1, self, ...ancestors(table, self).map(entry => entry.pid)]);
	// The extension host's parent is the app.
	const bundle = /^\/(?:(?! -| \/).)*?\.app\//.exec(table.get(table.get(self)?.ppid)?.command)?.[0];
	if (bundle) {
		for (const entry of table.values()) {
			if (entry.command.startsWith(bundle)) {
				guarded.add(entry.pid);
			}
		}
	}
	return guarded;
}

const AGENTS = [
	['Claude Code', /^(\S*\/)?claude( |$)|claude-code\/(cli|bin)|\/\.local\/share\/claude\/versions\//],
	['Codex', /^(\S*\/)?codex( |$)|@openai\/codex|\/bin\/codex( |$)/],
];
const SHELL = /^-?(\S*\/)?(zsh|bash|fish|sh|dash|nu|pwsh)( |$)/;
// An orphan on Linux is adopted by the user's service manager, not by pid 1.
const REAPER = /systemd --user|^\/(usr\/)?lib\/systemd\/systemd\b|^\/sbin\/init\b/;

/** `{ by, terminal }`: the agent, IsleCode terminal or shell in the parent chain, or `orphaned`. */
function startedBy(table, pid, terminals, userPlace) {
	const chain = ancestors(table, pid);
	const terminal = chain.find(entry => terminals.has(entry.pid))?.pid ?? (terminals.has(pid) ? pid : undefined);
	for (const entry of chain) {
		const agent = AGENTS.find(([, pattern]) => pattern.test(entry.command));
		if (agent) {
			return { by: agent[0], terminal };
		}
	}
	if (terminal !== undefined) {
		return { by: 'IsleCode Terminal', terminal };
	}
	if (chain.some(entry => SHELL.test(entry.command))) {
		return { by: 'Shell', terminal };
	}
	const top = chain.at(-1) ?? table.get(pid);
	const adopted = table.get(pid)?.ppid === 1 || (chain.length === 1 && REAPER.test(top.command));
	return { by: adopted && userPlace ? 'orphaned' : '', terminal };
}

/** Under the home folder (without its Library) or a temporary folder: where a person's work lives. */
function isUserPlace(cwd, home) {
	if (!cwd) {
		return false;
	}
	if (/^(\/private)?\/(tmp|var\/folders)\//.test(cwd)) {
		return true;
	}
	return cwd !== home && inside(cwd, home) && !inside(cwd, `${home}/Library`);
}

const SYSTEM_PATH = /^\/(System|usr\/libexec|usr\/sbin|Library\/(?!Developer|Frameworks|PostgreSQL))/;

/** `places` is the workspace folders and every worktree of their repositories; the longest match wins. */
function place(cwd, places) {
	let best;
	for (const candidate of places) {
		if (cwd && inside(cwd, candidate.path) && (!best || candidate.path.length > best.path.length)) {
			best = candidate;
		}
	}
	return best;
}

function classify({ cwd, command, kind, mine }, places, home) {
	const found = place(cwd, places);
	if (found) {
		return { group: found.here ? 'project' : 'worktree', place: found };
	}
	const bundled = APP.test(command);
	const userPlace = isUserPlace(cwd, home);
	const system = mine || SYSTEM_PATH.test(command) || (bundled && kind !== 'database' && !(kind !== 'other' && userPlace));
	return { group: !system && (userPlace || kind !== 'other') ? 'other' : 'system' };
}

/** A worker that shares its parent's sockets is the same service. */
function mergeWorkers(listening, table) {
	const byPid = new Map(listening.map(entry => [entry.pid, entry]));
	return listening.filter(entry => !ancestors(table, entry.pid).some(parent => {
		const owner = byPid.get(parent.pid);
		return owner && entry.sockets.every(socket => owner.sockets.some(other => other.port === socket.port));
	}));
}

const signature = command => command.replace(/(--port|-p)[ =]\d+/g, '').replace(/(:|\b)\d{4,5}\b/g, '').replace(/\s+/g, ' ').trim();

/**
 * The rows of the view. `snapshot`: listening processes, the `ps` table, cwds by pid and containers.
 * `context`: `self`, `uid`, `home`, `places` and the pids of IsleCode terminals.
 */
function buildRows({ listening, table, cwds, containers = [] }, { self, uid, home, places, terminals = new Set() }) {
	const guarded = protectedPids(table, self);
	const rows = [];
	const containerPorts = new Set(containers.flatMap(container => container.ports));
	for (const entry of mergeWorkers(listening, table)) {
		const info = table.get(entry.pid);
		if (!info) {
			continue;
		}
		let ports = [...new Set(entry.sockets.map(socket => socket.port))].sort((a, b) => a - b);
		// Docker's proxy holds the published ports; the containers are the rows for those.
		if (/docker|vpnkit|colima|orbstack|podman/i.test(info.command.split(' -')[0])) {
			ports = ports.filter(port => !containerPorts.has(port));
			if (!ports.length) {
				continue;
			}
		}
		const cwd = cwds.get(entry.pid);
		const command = maskCommand(info.command);
		const { name, kind } = describe(command, maskCommand(table.get(info.ppid)?.command ?? ''), maskCommand(entry.program));
		const where = classify({ cwd, command: info.command, kind, mine: guarded.has(entry.pid) }, places, home);
		const userPlace = where.group === 'project' || where.group === 'worktree' || (where.group === 'other' && isUserPlace(cwd, home));
		const starter = startedBy(table, entry.pid, terminals, userPlace);
		rows.push({
			key: `${entry.pid} ${info.started}`,
			pid: entry.pid,
			uid: info.uid,
			started: info.started,
			ports,
			host: entry.sockets.find(socket => socket.port === ports[0]).host,
			name: plain(name),
			kind,
			command: plain(command),
			cwd: plain(cwd),
			// The folder as it is on disk, never shown.
			root: cwd,
			rss: info.rss,
			cpu: info.cpu,
			group: where.group,
			branch: plain(where.place?.branch ?? ''),
			by: starter.by,
			terminal: starter.terminal,
			canStop: info.uid === uid && !guarded.has(entry.pid),
			// Copies are counted across the worktrees of one repository.
			copy: `${where.place ? `repository ${where.place.repository}` : cwd}\n${signature(command)}`,
			copies: 1,
		});
	}
	const counts = new Map();
	for (const row of rows) {
		counts.set(row.copy, (counts.get(row.copy) ?? 0) + 1);
	}
	for (const row of rows) {
		row.copies = row.group === 'system' ? 1 : counts.get(row.copy);
	}
	for (const container of containers) {
		const found = place(container.cwd, places);
		rows.push({
			key: `container ${container.id}`,
			container: container.id,
			ports: container.ports,
			host: '',
			name: plain(maskCommand(container.name)),
			kind: 'container',
			image: plain(maskCommand(container.image)),
			cwd: plain(container.cwd),
			root: container.cwd,
			group: found ? (found.here ? 'project' : 'worktree') : 'other',
			branch: plain(found?.branch ?? ''),
			by: '',
			canStop: true,
			copies: 1,
		});
	}
	return rows.sort((a, b) => a.ports[0] - b.ports[0]);
}

module.exports = { buildRows, ancestors, protectedPids, startedBy, inside, isUserPlace };
