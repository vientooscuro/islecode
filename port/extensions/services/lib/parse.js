'use strict';
// Parsers of lsof, ss, ps, git and docker output. All of it is untrusted text.

function address(name) {
	const at = name.lastIndexOf(':');
	const port = Number(name.slice(at + 1));
	if (at < 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
		return undefined;
	}
	const host = name.slice(0, at).replace(/^\[|\]$/g, '').replace(/%.*$/, '');
	return { host, port };
}

/** `lsof -F pcn`: a `p` line opens a process, `c` names it, each `n` is one socket. */
function parseLsofListen(text) {
	const processes = new Map();
	let current;
	for (const line of text.split('\n')) {
		const value = line.slice(1);
		if (line[0] === 'p') {
			const pid = Number(value);
			current = processes.get(pid) ?? { pid, program: '', sockets: [] };
			processes.set(pid, current);
		} else if (current && line[0] === 'c') {
			current.program = value;
		} else if (current && line[0] === 'n' && !value.includes('->')) {
			const socket = address(value);
			if (socket) {
				current.sockets.push(socket);
			}
		}
	}
	return [...processes.values()].filter(process => process.sockets.length);
}

/** `lsof -d cwd -F pn`. */
function parseLsofCwd(text) {
	const cwds = new Map();
	let pid;
	for (const line of text.split('\n')) {
		if (line[0] === 'p') {
			pid = Number(line.slice(1));
		} else if (line[0] === 'n' && pid) {
			cwds.set(pid, line.slice(1));
		}
	}
	return cwds;
}

/** `ss -ltnpH`. Sockets of other users come without a process: they are returned as `hidden` ports. */
function parseSs(text) {
	const processes = new Map();
	const hidden = new Set();
	for (const line of text.split('\n')) {
		const columns = line.trim().split(/\s+/);
		if (columns[0] !== 'LISTEN' || columns.length < 5) {
			continue;
		}
		const socket = address(columns[3]);
		if (!socket) {
			continue;
		}
		const owners = [...line.matchAll(/\("((?:[^"\\]|\\.)*)",pid=(\d+),fd=\d+\)/g)];
		if (!owners.length) {
			hidden.add(socket.port);
		}
		for (const [, program, text] of owners) {
			const pid = Number(text);
			const entry = processes.get(pid) ?? { pid, program, sockets: [] };
			entry.sockets.push(socket);
			processes.set(pid, entry);
		}
	}
	return { listening: [...processes.values()], hidden };
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([\d.,]+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s(.*)$/;

/** `ps -o pid=,ppid=,uid=,rss=,pcpu=,lstart=,command=` with the C time locale. */
function parsePs(text) {
	const table = new Map();
	for (const line of text.split('\n')) {
		const match = PS_LINE.exec(line);
		if (match) {
			const [, pid, ppid, uid, rss, cpu, started, command] = match;
			table.set(Number(pid), {
				pid: Number(pid),
				ppid: Number(ppid),
				uid: Number(uid),
				rss: Number(rss) * 1024,
				cpu: Number(cpu.replace(',', '.')),
				started: started.replace(/\s+/g, ' '),
				command: command.trim(),
			});
		}
	}
	return table;
}

function startedAt(started) {
	const [, month, day, time, year] = started.split(' ');
	return Date.parse(`${month} ${day} ${year} ${time}`);
}

// Only conventional names: a value with spaces must not leak a fragment of itself as a "name".
const ENV_NAME = /^([A-Z_][A-Z0-9_]*|npm_[a-z0-9_]+|(https?|no|all|ftp)_proxy)=/;

/** The names in what `ps eww` prints after the command. */
function envNamesFromPs(withEnvironment, command) {
	const rest = withEnvironment.trim().startsWith(command) ? withEnvironment.trim().slice(command.length) : '';
	return unique(rest.split(/\s+/).map(token => ENV_NAME.exec(token)?.[1]));
}

/** The names in `/proc/<pid>/environ`. */
function envNamesFromProc(environ) {
	return unique(environ.split('\0').map(entry => /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(entry)?.[1]));
}

const unique = names => [...new Set(names.filter(Boolean))].sort();

/** `git worktree list --porcelain`. */
function parseWorktrees(text) {
	const worktrees = [];
	for (const line of text.split('\n')) {
		if (line.startsWith('worktree ')) {
			worktrees.push({ path: line.slice(9), branch: '' });
		} else if (worktrees.length && line.startsWith('branch ')) {
			worktrees.at(-1).branch = line.slice(7).replace(/^refs\/heads\//, '');
		} else if (worktrees.length && line === 'detached') {
			worktrees.at(-1).branch = 'detached';
		}
	}
	return worktrees;
}

// JSON per field: a name or a label may hold tabs and newlines.
const DOCKER_FORMAT = '{"id":{{json .ID}},"name":{{json .Names}},"image":{{json .Image}},"ports":{{json .Ports}},"cwd":{{json (.Label "com.docker.compose.project.working_dir")}}}';
const CONTAINER_ID = /^[0-9a-f]{12,64}$/;

function json(line) {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

/** `docker ps --format DOCKER_FORMAT`: only containers with a published TCP port. */
function parseDocker(text) {
	const containers = [];
	for (const line of text.split('\n')) {
		const { id, name, image, ports: published, cwd } = json(line) ?? {};
		// The id goes back to `docker stop`: nothing but an id is taken.
		if (![id, name, image, published].every(value => typeof value === 'string') || !CONTAINER_ID.test(id)) {
			continue;
		}
		const ports = new Set();
		for (const [, from, to] of published.matchAll(/:(\d+)(?:-(\d+))?->[\d-]+\/tcp/g)) {
			for (let port = Number(from); port <= Math.min(Number(to ?? from), Number(from) + 15); port++) {
				ports.add(port);
			}
		}
		if (ports.size) {
			containers.push({ id, name, image, ports: [...ports].sort((a, b) => a - b), cwd: typeof cwd === 'string' && cwd ? cwd : undefined });
		}
	}
	return containers;
}

module.exports = { parseLsofListen, parseLsofCwd, parseSs, parsePs, startedAt, envNamesFromPs, envNamesFromProc, parseWorktrees, parseDocker, DOCKER_FORMAT };
