'use strict';
// Reads the link map Apple's ld writes with -map: which object file every byte of a binary came from. The map of a large
// app has hundreds of megabytes, so it is read as a stream, and an object keeps only its largest symbols.
const fs = require('node:fs');
const path = require('node:path').posix;
const { StringDecoder } = require('node:string_decoder');

const KEEP = 100;
const LITERALS = 'String Literals';
// Memory the app gets zeroed at launch. The file has no bytes for it.
const ZERO_FILL = /^__(?:bss|common|thread_bss|huge)$/;
const KINDS = { linker: 'Linker', dynamic: 'Dynamic Libraries', other: 'Other Object Files' };

/** Which group of the page an object file is in: its target, its static library, or one for all stubs of dynamic libraries. */
function classify(file) {
	if (file === 'linker synthesized') return { kind: 'linker', group: KINDS.linker, name: 'Linker Data' };
	const member = /^(.*?)(?:\[[^\]]*\])*\(([^()]+)\)$/.exec(file);
	if (member) return { kind: 'library', group: path.basename(member[1]).replace(/^lib(?=.)/, '').replace(/\.a$/, ''), name: path.basename(member[2]) };
	const name = path.basename(file);
	if (!/\.o$/.test(name)) return { kind: 'dynamic', group: KINDS.dynamic, name: name.replace(/\.(?:tbd|dylib)$/, '') };
	const target = /\/([^/]+)\.build\/Objects-[^/]+\//.exec(file)?.[1];
	if (target) return { kind: 'target', group: target, name };
	// Xcode merges the objects of a package's target into one file among the products.
	return /\/Products\/[^/]+\/[^/]+$/.test(file) ? { kind: 'library', group: name.slice(0, -2), name } : { kind: 'other', group: KINDS.other, name };
}

function createReader() {
	const result = { path: '', arch: '' };
	const objects = [], sections = [];
	let part, section, end = 0, lastStart = Infinity;

	function prune(object) {
		object.symbols.sort((a, b) => b.size - a.size);
		object.symbols.length = Math.min(object.symbols.length, KEEP);
		// From here on only a larger symbol can still get in.
		if (object.symbols.length === KEEP) object.floor = object.symbols[KEEP - 1].size;
	}

	/** The section of an address. The symbols are in address order, so it is nearly always the last one. */
	function sectionAt(address) {
		if (section && address >= section.start && address < section.end) return section;
		return sections.find(item => address >= item.start && address < item.end);
	}

	function symbol(line) {
		const match = /^0x([0-9A-Fa-f]+)\t0x([0-9A-Fa-f]+)\t\[\s*(\d+)\] (.*)$/.exec(line);
		if (!match) return;
		const address = parseInt(match[1], 16), length = parseInt(match[2], 16), object = objects[Number(match[3])];
		const own = length > 0 && object && sectionAt(address);
		if (!own) return;
		if (own !== section || address < lastStart) end = own.start;
		section = own;
		lastStart = address;
		// Two names of one function share its bytes.
		const size = Math.min(address + length, own.end) - Math.max(address, end);
		if (size <= 0) return;
		end = address + length;
		if (own.zero) return;
		object.size += size;
		if (match[4].startsWith('literal string: ')) {
			object.literals += size;
			return;
		}
		object.count++;
		if (size <= object.floor) return;
		object.symbols.push({ name: match[4], size });
		if (object.symbols.length >= KEEP * 2) prune(object);
	}

	function line(text) {
		if (text.startsWith('# ')) {
			const header = /^# (Path|Arch|Object files|Sections|Symbols|Dead Stripped Symbols):\s*(.*)$/.exec(text);
			if (header?.[1] === 'Path') result.path = header[2];
			else if (header?.[1] === 'Arch') result.arch = header[2];
			else if (header) part = header[1];
			return;
		}
		if (part === 'Symbols') return symbol(text);
		if (part === 'Object files') {
			const match = /^\[\s*(\d+)\] (.+)$/.exec(text);
			if (match) objects[Number(match[1])] = { file: match[2], size: 0, literals: 0, count: 0, floor: 0, symbols: [] };
		} else if (part === 'Sections') {
			const match = /^0x([0-9A-Fa-f]+)\t0x([0-9A-Fa-f]+)\t(\S+)\t(\S+)/.exec(text);
			if (!match) return;
			const start = parseInt(match[1], 16), size = parseInt(match[2], 16);
			sections.push({ name: `${match[3]} ${match[4]}`, start, end: start + size, size, zero: ZERO_FILL.test(match[4]) });
		}
	}

	function finish() {
		if (!sections.length) throw new Error('The linker wrote a link map this version cannot read.');
		const stored = sections.filter(item => !item.zero);
		const total = stored.reduce((sum, item) => sum + item.size, 0);
		const groups = new Map();
		const add = ({ kind, group, name }, size, symbols, more) => {
			const key = kind + '\n' + group;
			if (!groups.has(key)) groups.set(key, { name: group, kind, size: 0, files: [] });
			const owner = groups.get(key);
			owner.size += size;
			owner.files.push({ name, size, symbols, more });
		};
		let named = 0;
		for (const object of objects) {
			if (!object?.size) continue;
			named += object.size;
			if (object.literals) object.symbols.push({ name: LITERALS, size: object.literals });
			const all = object.count + (object.literals ? 1 : 0);
			prune(object);
			add(classify(object.file), object.size, object.symbols, all - object.symbols.length);
		}
		if (total > named) add({ kind: 'linker', group: KINDS.linker, name: 'Padding and Tables Without a Symbol' }, total - named, [], 0);
		const bySize = (a, b) => b.size - a.size || a.name.localeCompare(b.name);
		for (const group of groups.values()) group.files.sort(bySize);
		return { ...result, total, sections: stored.map(({ name, size }) => ({ name, size })).sort(bySize), groups: [...groups.values()].sort(bySize) };
	}

	return { line, finish };
}

/** Sizes are bytes of the binary file, the largest first. */
async function readLinkMap(file, signal) {
	const reader = createReader();
	const decoder = new StringDecoder('utf8');
	let rest = '';
	for await (const chunk of fs.createReadStream(file, { highWaterMark: 256 * 1024, signal })) {
		const lines = (rest + decoder.write(chunk)).split('\n');
		rest = lines.pop();
		for (const line of lines) reader.line(line);
		// Leave the extension host room for the other extensions between two chunks.
		await new Promise(setImmediate);
	}
	reader.line(rest);
	return reader.finish();
}

module.exports = { classify, readLinkMap };
