'use strict';
// Reads the listening processes: lsof and ps on macOS, ss, /proc and ps on Linux, behind one interface.

const childProcess = require('child_process');
const fs = require('fs');
const parse = require('./parse');

const PS_COLUMNS = 'pid=,ppid=,uid=,rss=,pcpu=,lstart=,command=';

/** `execFile` without a shell, bounded in time and output. */
function run(file, args, { timeout = 5000, okCodes = [], cwd, env: extra } = {}) {
	// The C time locale for `lstart`; UTF-8 so that paths are not escaped.
	const env = { ...process.env, LC_ALL: '', LC_TIME: 'C', LC_CTYPE: process.platform === 'darwin' ? 'UTF-8' : 'C.UTF-8', ...extra };
	return new Promise((resolve, reject) => {
		childProcess.execFile(file, args, { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024, killSignal: 'SIGKILL' }, (error, stdout) => {
			if (error && !okCodes.includes(error.code)) {
				reject(error);
			} else {
				resolve(stdout);
			}
		});
	});
}

const ps = async (exec, args) => parse.parsePs(await exec('ps', ['-ww', ...args, '-o', PS_COLUMNS], { okCodes: [1] }));

function darwin(exec) {
	const lsof = args => exec('/usr/sbin/lsof', ['-nP', '-w', ...args], { okCodes: [1] });
	return {
		async listening() {
			return { listening: parse.parseLsofListen(await lsof(['-iTCP', '-sTCP:LISTEN', '-F', 'pcn'])), hidden: new Set() };
		},
		table: () => ps(exec, ['-ax']),
		async cwds(pids) {
			return pids.length ? parse.parseLsofCwd(await lsof(['-a', '-d', 'cwd', '-p', pids.join(','), '-F', 'pn'])) : new Map();
		},
		async envNames(pid, command) {
			return parse.envNamesFromPs(await exec('ps', ['eww', '-o', 'command=', '-p', String(pid)]), command);
		},
	};
}

function linux(exec, files = fs.promises) {
	return {
		listening: async () => parse.parseSs(await exec('ss', ['-ltnpH'])),
		table: () => ps(exec, ['-e']),
		async cwds(pids) {
			const found = await Promise.all(pids.map(pid => files.readlink(`/proc/${pid}/cwd`).then(cwd => [pid, cwd], () => undefined)));
			return new Map(found.filter(Boolean));
		},
		envNames: async pid => parse.envNamesFromProc(await files.readFile(`/proc/${pid}/environ`, 'utf8')),
	};
}

/** `undefined` on a platform without a reader. */
function createSystem(platform = process.platform, exec = run) {
	const system = platform === 'darwin' ? darwin(exec) : platform === 'linux' ? linux(exec) : undefined;
	return system && { ...system, one: async pid => (await ps(exec, ['-p', String(pid)])).get(pid) };
}

module.exports = { createSystem, run };
