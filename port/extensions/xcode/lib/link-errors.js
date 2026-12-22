'use strict';
// Apple's ld prints a failure as a block of its own shape, with no "error:" in it: the symbol, then who uses it. This
// turns each block into one issue. The names come from the object files, so they are kept out of report-log's text(),
// which takes a long mangled name for a secret.
const path = require('node:path');

const MAX_SYMBOLS = 200;
const MAX_OBJECTS = 8;
const NOT_FOUND = /^ld: (?:error: )?(?:(library|framework) '([^']+)' not found|library not found for -l(\S+)|framework not found (\S+))/;
// xcodebuild puts "<project path>: <target>: " before a line it recognizes.
const PREFIX = /^\/.+?\.xcodeproj: [^:]+: (?=(?:ld|clang|clang\+\+|swiftc|swift-frontend|libtool): )/;

const clip = (value, limit) => {
	const clean = value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
	return clean.length > limit ? clean.slice(0, limit - 1) + '…' : clean;
};

/** ld's spelling without what the compiler adds: `_main` is `main`, `_OBJC_CLASS_$_Tally` is the class `Tally`. */
function readable(symbol) {
	const objc = /^_OBJC_(?:META)?CLASS_\$_(.+)$/.exec(symbol);
	if (objc) return { noun: 'class', name: objc[1] };
	return { noun: 'symbol', name: /^_\w+$/.test(symbol) && !symbol.startsWith('__Z') ? symbol.slice(1) : symbol };
}

/** `/x/Bar.o` is `Bar.o`; `/x/libFoo.a[3](Bar.o)` is too, of the library `libFoo.a`. */
function objectOf(raw) {
	const member = /^(.*?)(?:\[[^\]]*\])*\(([^()]+)\)$/.exec(raw);
	return member ? { name: path.posix.basename(member[2]), library: path.posix.basename(member[1]) } : { name: path.posix.basename(raw) };
}
const objectText = ({ name, library }) => clip(name, 60) + (library ? ` of ${clip(library, 60)}` : '');

function undefinedIssue({ symbol, uses, count, similar }) {
	const { noun, name } = readable(symbol);
	const [first] = uses;
	const by = first ? `, used ${first.user ? `by ${clip(readable(first.user).name, 90)} ` : ''}in ${objectText(first.object)}` : '';
	const others = count > 1 ? ` and ${count - 1} more ${count === 2 ? 'place' : 'places'}` : '';
	const hint = similar ? `Did you mean ${clip(readable(similar).name, 60)}?` : 'Add the file, package or framework that defines it to the target.';
	return {
		severity: 'error', message: `Undefined ${noun}: ${clip(name, 140)}${by}${others}. ${hint}`,
		link: { kind: 'undefined', name: symbol, objects: [...new Map(uses.map(use => [objectText(use.object), use.object])).values()] },
	};
}

function duplicateIssue({ symbol, objects }) {
	const { noun, name } = readable(symbol);
	const files = objects.map(objectText);
	const where = files.length > 1 ? `${files.slice(0, -1).join(', ')} and ${files.at(-1)}` : files[0] ?? 'several files';
	return {
		severity: 'error', message: `Duplicate ${noun}: ${clip(name, 140)}, defined in ${where}. Keep one definition or make the others private.`,
		link: { kind: 'duplicate', name: symbol, objects },
	};
}

function missingIssue(kind, raw) {
	const name = path.posix.basename(raw);
	return {
		severity: 'error', message: `The linker cannot find the ${kind} ${clip(name, 100)}. Check that it is built or installed and that the target's search paths include its folder.`,
		link: { kind: 'missing', name, objects: [] },
	};
}

function createLinkParser() {
	let block, entry, symbols = 0, reported = false;

	/** The issue of the symbol read so far, when the next line starts something else. */
	function close() {
		const done = entry;
		entry = undefined;
		if (!done || symbols >= MAX_SYMBOLS) return [];
		symbols++;
		reported = true;
		return [done.uses ? undefinedIssue(done) : duplicateIssue(done)];
	}

	/** The issues `line` completes, and whether the line is the linker's and so says nothing else. */
	function feed(line) {
		if (block === 'undefined') {
			const symbol = /^ {2}"(.+)", referenced from:$/.exec(line);
			if (symbol) {
				const issues = close();
				entry = { symbol: symbol[1], uses: [], count: 0 };
				return { issues, handled: true };
			}
			if (entry && /^ {3,}\S/.test(line)) {
				const similar = /^\s+\(maybe you meant: ([^,)]+)/.exec(line);
				const use = /^\s+(?:(.*\S) )?in (\S.*)$/.exec(line);
				if (similar) entry.similar = similar[1];
				else entry.count++;
				if (!similar && use && entry.uses.length < MAX_OBJECTS) entry.uses.push({ user: use[1], object: objectOf(use[2]) });
				return { issues: [], handled: true };
			}
		} else if (block === 'duplicate' && /^ {2,}\S/.test(line)) {
			if (entry.objects.length < MAX_OBJECTS) entry.objects.push(objectOf(line.trim()));
			return { issues: [], handled: true };
		}
		// stderr of xcodebuild can fall into a block. Only the linker's next line, a step or a gap ends it.
		if (block && !/^(?:$|ld: |clang|Ld |Undefined symbol|duplicate symbol |\/.+?\.xcodeproj: )/.test(line)) return { issues: [], handled: false };
		const issues = close();
		block = undefined;
		if (/^Undefined symbols?(?: for architecture \S+)?:$/.test(line)) {
			block = 'undefined';
			return { issues, handled: true };
		}
		const duplicate = /^duplicate symbol '(.+)' in:$/.exec(line);
		if (duplicate) {
			block = 'duplicate';
			entry = { symbol: duplicate[1], objects: [] };
			return { issues, handled: true };
		}
		if (/^Ld /.test(line)) {
			symbols = 0;
			reported = false;
		}
		const body = line.replace(PREFIX, '');
		const missing = NOT_FOUND.exec(body);
		if (missing) {
			reported = true;
			issues.push(missingIssue(missing[1] ?? (missing[3] ? 'library' : 'framework'), missing[2] ?? missing[3] ?? missing[4]));
			return { issues, handled: true };
		}
		// The summaries of what the blocks above already said.
		if (/^ld: (?:symbol\(s\) not found|\d+ duplicate symbols?)/.test(body)) return { issues, handled: true };
		if (/^clang(?:\+\+)?: error: linker command failed/.test(body)) {
			if (!reported) issues.push({ severity: 'error', message: 'The linker failed without naming a symbol. The Xcode output has its reason.' });
			return { issues, handled: true };
		}
		const other = /^ld: (?!warning:|note:|error:|fatal error:)(.+)$/.exec(body);
		if (other) {
			reported = true;
			issues.push({ severity: 'error', message: other[1] });
		}
		if (/^ld: (?:fatal )?error:/.test(body)) reported = true;
		return { issues, handled: !!other };
	}

	return { feed };
}

module.exports = { createLinkParser, readable, PREFIX };
