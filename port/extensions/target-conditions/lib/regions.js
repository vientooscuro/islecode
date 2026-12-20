'use strict';
// Which branches of nested `#if` blocks a target compiles, from the directives alone. A clause is 'active',
// 'inactive' or 'unknown'; only 'inactive' bodies are dimmed. With three values, `#elseif` after an unknown clause is
// unknown unless its own condition is false, and a false clause inside an unknown block is still inactive: its code
// is compiled in neither case.

const and = (a, b) => (a === false || b === false ? false : a && b ? true : undefined);
const not = value => (value === undefined ? undefined : !value);

/**
 * `directives` from scan(); `decide(directive, unknowns)` gives a condition's truth. Returns { inactive, clauses }:
 * `inactive` is a list of { start, end } line ranges (inclusive, directive lines excluded, nested ranges merged into
 * the outer one), `clauses` maps the line of each if/elseif/else to { state, unknowns, block } where `block` is the
 * line of its `#if`.
 */
function compute(directives, decide, lineCount) {
	const inactive = [];
	const clauses = new Map();
	const stack = [];
	let open;
	const close = (frame, endLine) => {
		const clause = frame.current;
		if (clause && clause.state === 'inactive' && frame.parent !== 'inactive' && clause.bodyStart <= endLine) {
			inactive.push({ start: clause.bodyStart, end: endLine });
		}
	};
	const begin = (frame, directive, condition) => {
		const unknowns = new Set();
		let state;
		// After a taken branch, or inside an inactive one, the condition is not even looked at, as the compiler does.
		if (frame.parent === 'inactive' || frame.noneTaken === false) {
			state = 'inactive';
		} else {
			const value = condition === true ? true : decide(directive, unknowns);
			const taken = and(frame.noneTaken, value);
			frame.noneTaken = and(frame.noneTaken, not(value));
			state = taken === false ? 'inactive' : taken === true && frame.parent === 'active' ? 'active' : 'unknown';
		}
		frame.current = { state, bodyStart: directive.endLine + 1 };
		clauses.set(directive.line, { state, unknowns: [...unknowns], block: frame.line });
	};
	for (const directive of directives) {
		if (directive.kind === 'if') {
			const parent = open ? open.current.state : 'active';
			if (open) stack.push(open);
			open = { line: directive.line, parent, noneTaken: true, current: undefined };
			begin(open, directive);
		} else if (!open) {
			continue;
		} else if (directive.kind === 'elseif' || directive.kind === 'else') {
			close(open, directive.line - 1);
			begin(open, directive, directive.kind === 'else' ? true : undefined);
		} else {
			close(open, directive.line - 1);
			open = stack.pop();
		}
	}
	// An `#if` the document leaves open runs to its end, as the compiler reports it.
	for (; open; open = stack.pop()) close(open, lineCount - 1);
	inactive.sort((a, b) => a.start - b.start);
	return { inactive, clauses };
}

module.exports = { compute };
