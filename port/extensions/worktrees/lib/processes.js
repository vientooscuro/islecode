'use strict';
const childProcess = require('child_process');
const fs = require('fs');

// Git runs inside a worktree for a moment, this scan's own calls among them.
const IGNORED = new Set(['git', 'lsof']);

function lsof() {
	return new Promise(resolve => {
		// A C locale would make lsof escape non-ASCII paths.
		const env = { ...process.env, LC_ALL: 'en_US.UTF-8' };
		childProcess.execFile('lsof', ['-w', '-d', 'cwd', '-Fpcn'], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, env }, (error, stdout) => resolve(listing(error, stdout)));
	});
}

/** A listing that was cut off would call an occupied worktree free. lsof exits 1 when it could not read some process. */
function listing(error, stdout) {
	const complete = !error || (error.code === 1 && !error.killed && !error.signal);
	return complete && stdout ? parseLsof(stdout) : null;
}

function parseLsof(text) {
	const found = [];
	let pid;
	let command;
	for (const line of text.split('\n')) {
		if (line[0] === 'p') {
			pid = Number(line.slice(1));
		} else if (line[0] === 'c') {
			command = line.slice(1);
		} else if (line[0] === 'n') {
			found.push({ pid, command, cwd: line.slice(1) });
		}
	}
	return found;
}

async function proc() {
	const found = [];
	for (const name of await fs.promises.readdir('/proc')) {
		if (!/^\d+$/.test(name)) {
			continue;
		}
		try {
			const cwd = await fs.promises.readlink(`/proc/${name}/cwd`);
			const command = (await fs.promises.readFile(`/proc/${name}/comm`, 'utf8')).trim();
			found.push({ pid: Number(name), command, cwd });
		} catch {
			// Another user's process, or one that ended.
		}
	}
	return found;
}

/** The working directory of each process this user can see, or null when that cannot be told. */
async function workingDirectories() {
	const found = process.platform === 'linux' ? await proc().catch(() => null) : process.platform === 'win32' ? null : await lsof();
	return found && found.filter(entry => entry.pid !== process.pid && !IGNORED.has(entry.command));
}

module.exports = { workingDirectories, parseLsof, listing };
