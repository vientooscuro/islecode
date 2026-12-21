'use strict';
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { References } = require('./apple-sections');
const { GraphError } = require('./limits');
const MAX_OUTPUT_BYTES = 192 * 1024 * 1024;
const TREE_LIMIT = 20000;
const MAX_DEPTH = 128;
const MAX_LINE = 4096;
const READ_ERROR = 'macOS could not read the memory graph. Check the file or process permissions.';

// Older leaks versions may expose only -referenceTree. It chooses one possible parent per allocation.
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

	get full() { return this.nodes.length >= TREE_LIMIT; }

	result() {
		if (!this.allocations) throw new GraphError('The memory graph contains no supported reference tree.');
		const edges = [];
		this.nodes.forEach((node, to) => {
			if (node.parent < 0) node.root = true;
			else edges.push({ from: node.parent, to, label: '' });
		});
		return { source: 'tree', nodes: this.nodes, edges, partial: this.partial || this.allocations !== this.total };
	}
}

function read({ fd, pid }, signal, start, tree, mode) {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		// Use the validated descriptor, never a path that could be exchanged for another file or a PID.
		const target = fd == null ? String(pid) : '/dev/fd/3';
		const stdio = ['ignore', 'pipe', 'pipe'];
		if (fd != null) stdio.push(fd);
		const child = start('/usr/bin/leaks', ['-noContent', '-nostacks', '-nosources', '-quiet', mode, target], {
			cwd: '/', stdio, env: { LANG: 'C', LC_ALL: 'C', PATH: '/usr/bin:/bin' },
		});
		const decoder = new StringDecoder('utf8');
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
		const timer = setTimeout(() => stop(new GraphError('Reading the memory graph timed out.')), 45000);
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
			const lines = (rest + decoder.write(chunk)).split('\n');
			rest = lines.pop();
			if (rest.length > MAX_LINE) return stop();
			for (const line of lines) {
				if (tree.full) return stop();
				tree.line(line);
			}
		});
		child.once('close', code => {
			clearTimeout(timer);
			signal.removeEventListener('abort', cancel);
			if (failure) return reject(failure);
			// Older tools may reject -debug before printing any sections.
			if (!stopped && fd != null && mode === '-debug' && code > 1 && !tree.nodes.length) return resolve();
			// Both 0 and 1 are successful tool runs. A leak count cannot be inferred from tree membership.
			if (!stopped && code !== 0 && code !== 1) return reject(new GraphError(READ_ERROR));
			try {
				signal.throwIfAborted();
				if (!stopped && rest && !tree.full) tree.line(rest + decoder.end());
				if (stopped && !tree.nodes.length) throw new GraphError(READ_ERROR);
				resolve(tree.result());
			} catch (error) {
				reject(error);
			}
		});
	});
}

async function readApple(target, signal, start = spawn) {
	const { pid, fd } = target;
	if (fd == null && !(Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff)) throw new GraphError(READ_ERROR);
	const graph = await read(target, signal, start, new References(), '-debug');
	if (graph) return graph;
	// Do not inspect a live PID twice. Only an open snapshot is stable across both runs.
	if (fd == null) throw new GraphError(READ_ERROR);
	return read(target, signal, start, new TreeReader(), '-referenceTree');
}

module.exports = { readApple, TREE_LIMIT };
