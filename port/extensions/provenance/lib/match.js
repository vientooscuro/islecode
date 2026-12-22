'use strict';
// Which recorded edit wrote a line. A block is what one edit left in a file: its lines and which of them the edit
// added; the others are context that only helps to place it.

const EXACT = 2;
const LIKELY = 1;
const NONE = 0;

const PUNCTUATION = /^[\s{}()[\];,<>/*#=+\-:.|&!?`'"]*$/;
const BOILERPLATE = /^\s*(import\b|export \{|from\b|use\b|using\b|#include\b|package\b|(const|let|var)\s+[\w{}\s,]+=\s*require\(|(else|try|finally|do)\s*\{|return( (true|false|null|undefined|nil|None|self|this))?;?$|break;?$|continue;?$|pass$|'use strict';?$|@\w+$|#\[[\w()]+\]$)/;

const isTrivial = text => {
	const bare = text.trim();
	return bare.length < 4 || PUNCTUATION.test(bare) || BOILERPLATE.test(text);
};

const trimEnd = text => text.replace(/[\s\r]+$/, '');

// The neighbours of the line that the block holds in the same places. Blank and punctuation lines do not break a run
// and do not count towards it.
function neighbours(file, i, block, j) {
	let count = 0;
	for (const step of [-1, 1]) {
		for (let k = step; Math.abs(k) <= 6; k += step) {
			const a = file[i + k];
			const b = block[j + k];
			if (a === undefined || b === undefined || trimEnd(a) !== trimEnd(b)) {
				break;
			}
			if (!PUNCTUATION.test(a)) {
				count++;
			}
		}
	}
	return count;
}

function grade(text, line, context, unique) {
	if (isTrivial(text)) {
		// A brace or an import is everywhere: only its neighbours can place it, and never for certain.
		return context >= 2 ? LIKELY : NONE;
	}
	const bare = text.trim();
	if (trimEnd(text) === trimEnd(line)) {
		if (context >= 1 || (unique && bare.length >= 30)) {
			return EXACT;
		}
		return bare.length >= 8 ? LIKELY : NONE;
	}
	return context >= 1 ? LIKELY : NONE;
}

// Every line of the file, by its trimmed text.
function lineCounts(file) {
	const counts = new Map();
	for (const line of file) {
		const key = line.trim();
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return counts;
}

// The best place in one block for line i of the file, or undefined.
function matchBlock(file, i, block, counts) {
	const text = file[i];
	const bare = text.trim();
	if (!bare) {
		return undefined;
	}
	const unique = counts.get(bare) === 1;
	let best;
	for (let j = 0; j < block.lines.length; j++) {
		if (!block.added[j]) {
			continue;
		}
		const line = block.lines[j];
		let confidence = NONE;
		let context = 0;
		if (line.trim() === bare) {
			context = neighbours(file, i, block.lines, j);
			confidence = grade(text, line, context, unique);
		} else if (block.partial && (j === 0 || j === block.lines.length - 1) && line.trim().length >= 20 && text.includes(line.trim())) {
			// An edit may replace a part of a line, so the ends of its new text are fragments.
			context = Math.max(neighbours(file, i, block.lines, j), 0);
			confidence = context >= 1 ? LIKELY : NONE;
		}
		if (confidence && (!best || confidence > best.confidence || (confidence === best.confidence && context > best.context))) {
			best = { confidence, context };
		}
	}
	return best;
}

// Later edits win among equally certain ones; a copy of the same edit in a resumed session loses to the original.
function better(a, b) {
	if (!b) {
		return true;
	}
	if (a.confidence !== b.confidence) {
		return a.confidence > b.confidence;
	}
	if (a.time !== b.time) {
		return a.time > b.time;
	}
	return a.age < b.age;
}

module.exports = { EXACT, LIKELY, NONE, isTrivial, lineCounts, matchBlock, better };
