'use strict';
// fwcd 0.4.4 launches through JDI without a DAP ProcessEvent. Find only a new
// JVM started by this host's adapter. Use main classes, never VM or app arguments.
const exec = require('node:util').promisify(require('node:child_process').execFile);

async function read(file, args, signal) {
	const { stdout } = await exec(file, args, {
		signal, timeout: 3000, maxBuffer: 1024 * 1024, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
	});
	return stdout;
}

async function parents(signal) {
	const rows = await read('/bin/ps', ['-U', String(process.getuid()), '-o', 'pid=,ppid='], signal);
	const result = new Map();
	for (const [, pid, parent] of rows.matchAll(/^[ \t]*(\d+)[ \t]+(\d+)[ \t]*$/gm)) result.set(+pid, +parent);
	return result;
}

function launched(mainClass, before, after, jps, host) {
	const names = new Map();
	for (const [, pid, name] of jps.matchAll(/^(\d+) (\S+)$/gm)) names.set(+pid, name);
	// If two adapters are present, a single visible child can still belong
	// to the other launch (for example when one VM disables perf data).
	const adapters = [...names.keys()].filter(pid => names.get(pid) === 'org.javacs.ktda.KDAMainKt' && after.get(pid) === host);
	if (adapters.length !== 1 || before.get(adapters[0]) !== host) return;
	const matches = [...names.keys()].filter(pid => names.get(pid) === mainClass && !before.has(pid) && after.get(pid) === adapters[0]);
	if (matches.length === 1) return matches[0];
}

function watch(mainClass) {
	if (process.platform !== 'darwin' || typeof mainClass !== 'string' || !mainClass) return;
	const token = new AbortController();
	const before = parents(token.signal).catch(() => undefined);
	return {
		abort: () => token.abort(),
		async resolve() {
			const previous = await before;
			if (!previous || token.signal.aborted) return;
			try {
				const names = await read('/usr/bin/jps', ['-l'], token.signal);
				const next = await parents(token.signal);
				return launched(mainClass, previous, next, names, process.pid);
			} catch {
				// A JDK may disable performance data. The process picker remains available.
			}
		},
	};
}

module.exports = { watch, launched };
