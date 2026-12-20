'use strict';
// macOS leaks(1) -referenceTree chooses one possible parent per allocation. It does not report edge strength.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_NODES = 20000;
const MAX_DEPTH = 128;
const MAX_LINE = 4096;
const INVALID_FILE = 'Choose a local, regular .memgraph file up to 256 MiB without symbolic links.';
const READ_ERROR = 'macOS could not read the selected memory graph.';
class GraphError extends Error {}

// Keep only the destination, never a source symbol, stack, path, content description or the raw line.
// The parenthesized size in the tree prefix describes the branch. Allocation sizes are in square brackets.
function allocation(line, depth) {
	const arrow = line.lastIndexOf(' --> ');
	const target = (arrow < 0 ? line : line.slice(arrow + 5)).replace(/^\d+ bytes? into /, '');
	const region = /^VM: .{1,240}? +(0x[\da-f]{1,16})-(0x[\da-f]{1,16}) +\[V=/i.exec(target);
	if (region) {
		const size = Number(BigInt(region[2]) - BigInt(region[1]));
		if (size > 0 && Number.isSafeInteger(size)) return { kind: 'region', type: 'VM Region', address: region[1], size };
		return;
	}
	const block = /^(?:<(.{1,320}) )?(0x[\da-f]{1,16})>? +\[(\d{1,16})\](?: |$)/i.exec(target);
	if (block && Number.isSafeInteger(Number(block[3]))) {
		const type = /^([A-Za-z_$][\w.$]{0,159})(?=$|[ <])/.exec(block[1] ?? '')?.[1] ?? 'Allocation';
		return { kind: 'allocation', type, address: block[2], size: Number(block[3]) };
	}
	if (!depth && arrow < 0) {
		if (/^Stack of thread \d+/.test(target)) return { kind: 'stack', type: 'Thread Stack' };
		if (/ __DATA\w* /.test(target)) return { kind: 'group', type: 'Global References' };
	}
}

class TreeReader {
	nodes = [];
	parents = [];
	partial = false;
	allocations = 0;

	line(value) {
		if (!value || value.length > MAX_LINE) {
			if (value) this.skipBranch();
			return;
		}
		if (this.total === undefined) {
			const total = /^ *(\d+) \([^)]+\) << TOTAL >>/.exec(value);
			if (total) this.total = Number(total[1]);
			return;
		}
		// Each depth adds two columns. Continuation lines in VM descriptions have no tree prefix.
		const row = /^([ +!:|.]{1,280})\d+ \([\d.]+(?: bytes?|[KMGTPE])?\) (.+)$/.exec(value);
		if (!row) {
			if (/^ +\S/.test(value)) this.skipBranch();
			return;
		}
		if (this.indent === undefined && !row[1].trim()) this.indent = row[1].length;
		const depth = (row[1].length - this.indent) / 2;
		if (!Number.isInteger(depth) || depth < 0) return this.skipBranch();
		if (depth > MAX_DEPTH || depth > this.parents.length) {
			this.partial = true;
			return;
		}
		this.parents.length = depth;
		const item = allocation(row[2], depth);
		if (!item) {
			this.partial = true;
			return;
		}
		// A stack counts toward TOTAL even without a displayed address. A symbol grouping does not.
		if (item.kind !== 'group') this.allocations++;
		const parent = this.parents.at(-1) ?? -1;
		this.parents.push(this.nodes.length);
		this.nodes.push({ parent, ...item });
	}

	skipBranch() {
		this.partial = true;
		this.parents.length = 0;
	}

	result() {
		if (!this.allocations) throw new GraphError('The memory graph contains no supported reference tree.');
		return { nodes: this.nodes, partial: this.partial || this.allocations !== this.total };
	}
}

function referenceTree(fd, signal, start) {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		// Pass the already validated file descriptor, so a path replacement cannot redirect the reader.
		const child = start('/usr/bin/leaks', ['-noContent', '-nostacks', '-nosources', '-quiet', '-referenceTree', '/dev/fd/3'], {
			cwd: '/', stdio: ['ignore', 'pipe', 'pipe', fd], env: { LANG: 'C', LC_ALL: 'C', PATH: '/usr/bin:/bin' },
		});
		const tree = new TreeReader();
		let output = 0;
		let diagnostics = 0;
		let rest = '';
		let stopped = false;
		let failure;
		function stop(error) {
			if (stopped) return;
			stopped = true;
			failure = error;
			tree.partial = true;
			child.kill('SIGKILL');
		}
		const cancel = () => stop(signal.reason);
		const timer = setTimeout(() => stop(new GraphError('Reading the memory graph timed out.')), 20000);
		signal.addEventListener('abort', cancel, { once: true });
		const fail = () => stop(new GraphError(READ_ERROR));
		child.once('error', fail);
		child.stderr.on('error', fail).on('data', chunk => {
			diagnostics += chunk.length;
			if (diagnostics > 65536) stop(new GraphError('The memory graph reader produced excessive diagnostics.'));
		});
		child.stdout.on('error', fail).on('data', chunk => {
			if (stopped) return;
			output += chunk.length;
			if (output > MAX_OUTPUT_BYTES) return stop();
			const lines = (rest + chunk.toString('utf8')).split('\n');
			rest = lines.pop();
			if (rest.length > MAX_LINE) return stop();
			for (const line of lines) {
				if (tree.nodes.length >= MAX_NODES) return stop();
				tree.line(line);
			}
		});
		child.once('close', code => {
			clearTimeout(timer);
			signal.removeEventListener('abort', cancel);
			if (failure) return reject(failure);
			// Both 0 and 1 are successful tool runs. A leak count cannot be inferred from tree membership.
			if (!stopped && code !== 0 && code !== 1) return reject(new GraphError(READ_ERROR));
			try {
				if (!stopped && rest && tree.nodes.length < MAX_NODES) tree.line(rest);
				resolve(tree.result());
			} catch (error) {
				reject(error);
			}
		});
	});
}

async function readMemoryGraph(uri, signal, start = spawn) {
	const file = uri?.fsPath;
	if (uri?.scheme !== 'file' || uri.authority || typeof file !== 'string' || !path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.memgraph') {
		throw new GraphError(INVALID_FILE);
	}
	let handle;
	try {
		signal.throwIfAborted();
		const before = await fs.promises.lstat(file);
		if (!before.isFile() || !before.size || before.size > MAX_FILE_BYTES) throw new GraphError(INVALID_FILE);
		handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		const after = await handle.stat();
		if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size) throw new GraphError(INVALID_FILE);
		return await referenceTree(handle.fd, signal, start);
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof GraphError) throw error;
		throw new GraphError(handle ? READ_ERROR : INVALID_FILE);
	} finally {
		await handle?.close();
	}
}

module.exports = { readMemoryGraph, GraphError, MAX_FILE_BYTES, MAX_NODES };
