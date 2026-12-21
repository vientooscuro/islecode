'use strict';
// leaks(1) -debug lists both directions. Consume only CONTENTS to preserve
// repeated pointers exactly once, including self references and closures.
const { identifier, MAX_NODES, MAX_EDGES } = require('./limits');

function allocation(value) {
	const block = /^(?:<(.{1,320}) )?(0x[\da-f]{1,16})>? +\[(\d{1,16})\](?: |$)/i.exec(value);
	if (block && Number.isSafeInteger(+block[3])) {
		const type = identifier(block[1], 'Allocation');
		const kind = /^(?:Closure context|__NS\w*Block__)/.test(type) ? 'closure' : type === 'Allocation' ? 'allocation' : 'object';
		return { kind, type, address: block[2].toLowerCase(), size: +block[3] };
	}
	const vm = /^VM: (.{1,240}?) +(0x[\da-f]{1,16})-(0x[\da-f]{1,16}) +\[V=/i.exec(value);
	if (vm) {
		const size = Number(BigInt(vm[3]) - BigInt(vm[2]));
		if (!Number.isSafeInteger(size) || size <= 0) return;
		const address = vm[2].toLowerCase();
		const stack = vm[1] === 'Stack' && /\bthread (\d+)\b/.exec(value);
		if (stack) return { kind: 'stack', type: 'Stack · Thread ' + stack[1], root: true, address, size };
		const root = /^__(?:DATA|AUTH|TPRO|OBJC)/.test(vm[1]);
		const type = /^(?:__[A-Z_]+|[a-zA-Z ]{1,36})$/.test(vm[1]) ? 'VM: ' + vm[1] : 'VM Region';
		return { kind: 'region', type, address, size, root };
	}
}

function pointer(prefix, kind) {
	// A stack symbol, source address or raw description must never become a field label.
	const field = /^\s*\+(\d{1,12}):\s*(?:(__\w+)\s+)?(.*?)\s*0x[\da-f]+$/i.exec(prefix);
	if (!field) return { label: '', strength: 'conservative' };
	const strength = field[2] === '__strong' ? 'strong' : field[2] === '__weak' ? 'weak' :
		/^__(?:unowned|unsafe_unretained|unretained)$/.test(field[2]) ? 'unowned' : 'conservative';
	const offset = '+' + field[1] + ' B';
	if (kind === 'stack' || kind === 'region' || kind === 'group') return { label: offset, strength: 'conservative' };
	const label = field[3] === '[capture]' ? field[3] : identifier(field[3], offset);
	return { label, strength };
}

class References {
	nodes = [];
	edges = [];
	ids = new Map();
	partial = false;

	add(item) {
		if (!item) return;
		const key = (item.kind === 'region' || item.kind === 'stack' ? 'vm:' : 'block:') + item.address;
		let id = this.ids.get(key);
		if (id === undefined) {
			id = this.nodes.length;
			this.nodes.push(item);
			this.ids.set(key, id);
		}
		return id;
	}

	line(line) {
		if (line.startsWith('SCANNING ')) {
			this.contents = false;
			const value = line.slice(9);
			this.from = this.add(allocation(value));
			if (this.from === undefined) {
				const thread = /^Thread (\d+)\b/.exec(value);
				const type = thread ? 'Thread ' + thread[1] :
					['Kernel Pointers Into User Space', '<autoreleasepool boundary>', '<Swift Task Owned>'].includes(value) ? value : undefined;
				if (type) this.from = this.nodes.push({ kind: 'group', type, root: true }) - 1;
				else this.partial = true;
			}
		} else if (line === 'CONTENTS:') {
			this.contents = true;
		} else if (!line) {
			this.contents = false;
		} else if (line.startsWith('NODE COUNT:')) {
			this.expected = Number(/\bREFS COUNT: +(\d+)/.exec(line)?.[1]);
		} else if (this.contents && this.from !== undefined) {
			const split = line.indexOf(' --> ');
			if (split < 0) return;
			const to = this.add(allocation(line.slice(split + 5).replace(/^\d+ bytes? into /, '')));
			if (to === undefined) this.partial = true;
			else this.edges.push({ from: this.from, to, ...pointer(line.slice(0, split), this.nodes[this.from].kind) });
		}
	}

	get full() { return this.nodes.length >= MAX_NODES || this.edges.length >= MAX_EDGES; }

	result() {
		if (!this.ids.size) return;
		return { source: 'apple', nodes: this.nodes, edges: this.edges, partial: this.partial || this.expected !== this.edges.length };
	}
}

module.exports = { References };
