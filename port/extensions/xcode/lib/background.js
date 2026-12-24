'use strict';
// macOS's background policy for the tools of one lookup, and its end when somebody waits for the answer. A process that
// puts itself in the background (`taskpolicy -b <tool>`) cannot be taken out from outside, so the policy is given to the
// running tool. Its later children inherit it, and each process has to be taken out on its own.
const { execFile } = require('node:child_process');

const TASKPOLICY = '/usr/sbin/taskpolicy';
// A child started between the listing and the end of its parent's policy still inherits it, so the tree is read again.
const ROUNDS = 5;

const call = (file, args) => new Promise(resolve => execFile(file, args, (error, stdout) => resolve(error ? '' : stdout)));

/** The processes below `root` in the output of `ps -axo pid=,ppid=`. */
function descendants(text, root) {
	const children = new Map();
	for (const line of text.split('\n')) {
		const [pid, parent] = line.trim().split(/\s+/).map(Number);
		if (!pid) continue;
		if (children.has(parent)) children.get(parent).push(pid);
		else children.set(parent, [pid]);
	}
	const found = [];
	for (const queue = [root]; queue.length;) {
		const next = children.get(queue.pop()) ?? [];
		found.push(...next);
		queue.push(...next);
	}
	return found;
}

class Background {
	raised = false;
	running = new Map();
	followers = new Set();

	/** Takes a tool that just started. */
	started(child) {
		if (this.raised || process.platform !== 'darwin' || !child.pid) return;
		this.running.set(child, call(TASKPOLICY, ['-b', '-p', String(child.pid)]));
		child.once('exit', () => this.running.delete(child));
	}

	/** `other`, a run this lookup waits for, is raised with it. */
	follow(other) {
		this.followers.add(other);
	}

	unfollow(other) {
		this.followers.delete(other);
	}

	/** The tools under way get the normal priority, and so do the later ones. */
	async raise() {
		if (this.raised) return;
		this.raised = true;
		for (const other of this.followers) void other.raise();
		this.followers.clear();
		await Promise.all([...this.running].map(async ([child, applied]) => {
			await applied;
			const lifted = new Set();
			const lift = pids => Promise.all(pids.map(pid => {
				lifted.add(pid);
				return call(TASKPOLICY, ['-B', '-p', String(pid)]);
			}));
			if (this.running.has(child)) await lift([child.pid]);
			for (let round = 0; round < ROUNDS && this.running.has(child); round++) {
				const found = descendants(await call('/bin/ps', ['-axo', 'pid=,ppid=']), child.pid).filter(pid => !lifted.has(pid));
				if (!found.length || !this.running.has(child)) break;
				await lift(found);
			}
		}));
	}
}

module.exports = { Background, descendants };
