'use strict';
// Conditions of `#if` lines, parsed once per directive and evaluated per target. Swift conditions are booleans; C
// conditions (Objective-C) are integers. Both evaluate with three values: a branch whose truth depends on something
// the build settings do not decide (`canImport`, a macro from a header, an identifier no target defines) is
// `undefined`, and `false && unknown` is still false, `true || unknown` still true.

class ParseError extends Error {}

const SWIFT_TOKEN = /\s*(?:(&&|\|\||[!(),])|([A-Za-z_][A-Za-z0-9_]*)|([0-9][0-9A-Za-z_.]*))/y;

/** Swift `#if` condition to a tree; throws ParseError on text the compiler would reject too. */
function parseSwift(text) {
	const tokens = [];
	SWIFT_TOKEN.lastIndex = 0;
	let index = 0;
	while (index < text.length) {
		if (/^\s*$/.test(text.slice(index))) break;
		SWIFT_TOKEN.lastIndex = index;
		const match = SWIFT_TOKEN.exec(text);
		if (!match) throw new ParseError(`Unexpected '${text.slice(index).trim()[0]}'`);
		index = SWIFT_TOKEN.lastIndex;
		if (match[2] && text[index] === '(') {
			// A call keeps its argument as text: `swift(>=5.9)`, `canImport(A.B, _version: 2)`.
			let depth = 0;
			let end = index;
			for (; end < text.length; end++) {
				if (text[end] === '(') depth++;
				else if (text[end] === ')' && --depth === 0) break;
			}
			if (depth !== 0) throw new ParseError(`Unclosed '(' after ${match[2]}`);
			tokens.push({ call: match[2], arg: text.slice(index + 1, end).trim() });
			index = end + 1;
		} else {
			tokens.push(match[1] ? { op: match[1] } : match[2] ? { id: match[2] } : { number: match[3] });
		}
	}
	let at = 0;
	const peek = () => tokens[at];
	const isOp = op => tokens[at]?.op === op;
	function or() {
		let left = and();
		while (isOp('||')) {
			at++;
			left = { t: 'or', a: left, b: and() };
		}
		return left;
	}
	function and() {
		let left = unary();
		while (isOp('&&')) {
			at++;
			left = { t: 'and', a: left, b: unary() };
		}
		return left;
	}
	function unary() {
		if (isOp('!')) {
			at++;
			return { t: 'not', e: unary() };
		}
		const token = peek();
		if (!token) throw new ParseError('Missing condition');
		at++;
		if (token.op === '(') {
			const inner = or();
			if (!isOp(')')) throw new ParseError("Expected ')'");
			at++;
			return inner;
		}
		if (token.call) return { t: 'call', name: token.call, arg: token.arg };
		if (token.id === 'true' || token.id === 'false') return { t: 'bool', v: token.id === 'true' };
		if (token.id) return { t: 'id', name: token.id };
		if (token.number === '1' || token.number === '0') return { t: 'bool', v: token.number === '1' };
		throw new ParseError(`Unexpected '${token.op ?? token.number}'`);
	}
	const tree = or();
	if (at !== tokens.length) throw new ParseError(`Unexpected '${tokens[at].op ?? tokens[at].id ?? tokens[at].number ?? tokens[at].call}'`);
	return tree;
}

const not = value => (value === undefined ? undefined : !value);

/**
 * Evaluates a Swift tree. `env.identifier(name)` and `env.call(name, arg)` return true, false or undefined; the names
 * that made a result unknown go to `unknowns` when given.
 */
function evaluateSwift(tree, env, unknowns) {
	switch (tree.t) {
		case 'bool':
			return tree.v;
		case 'not':
			return not(evaluateSwift(tree.e, env, unknowns));
		case 'and': {
			const a = evaluateSwift(tree.a, env, unknowns);
			if (a === false) return false;
			const b = evaluateSwift(tree.b, env, unknowns);
			return b === false ? false : a && b ? true : undefined;
		}
		case 'or': {
			const a = evaluateSwift(tree.a, env, unknowns);
			if (a === true) return true;
			const b = evaluateSwift(tree.b, env, unknowns);
			return b === true ? true : a === false && b === false ? false : undefined;
		}
		case 'id': {
			const value = env.identifier(tree.name);
			if (value === undefined) unknowns?.add(tree.name);
			return value;
		}
		case 'call': {
			const value = env.call(tree.name, tree.arg);
			if (value === undefined) unknowns?.add(`${tree.name}(${tree.arg})`);
			return value;
		}
	}
	return undefined;
}

// C preprocessor conditions, as clang evaluates them (C11 6.10.1): integer arithmetic, `defined`, every other
// identifier the value of its macro or 0. Calls such as `__has_include(...)` or `__has_feature(x)` are unknown.
const C_TOKEN = /\s*(?:(0[xX][0-9A-Fa-f]+|[0-9]+)[uUlL]*|([A-Za-z_][A-Za-z0-9_]*)|('(?:\\.|[^'\\])*')|(<<|>>|<=|>=|==|!=|&&|\|\||[-+*/%<>!~&|^?:(),]))/y;

function tokenizeC(text) {
	const tokens = [];
	let index = 0;
	while (index < text.length) {
		if (/^\s*$/.test(text.slice(index))) break;
		C_TOKEN.lastIndex = index;
		const match = C_TOKEN.exec(text);
		if (!match) throw new ParseError(`Unexpected '${text.slice(index).trim()[0]}'`);
		index = C_TOKEN.lastIndex;
		if (match[1] !== undefined) tokens.push({ number: Number(match[1].startsWith('0') && /^0[0-7]+$/.test(match[1]) ? parseInt(match[1], 8) : match[1]) });
		else if (match[2] && match[2] !== 'defined' && /^\s*\(/.test(text.slice(index))) {
			// A function-like macro or a feature test (`__has_include(<UIKit/UIKit.h>)`): its argument is not C.
			let depth = 0;
			let end = text.indexOf('(', index);
			for (; end < text.length; end++) {
				if (text[end] === '(') depth++;
				else if (text[end] === ')' && --depth === 0) break;
			}
			if (depth !== 0) throw new ParseError(`Unclosed '(' after ${match[2]}`);
			tokens.push({ unknown: `${match[2]}(${text.slice(text.indexOf('(', index) + 1, end).trim()})` });
			index = end + 1;
		} else if (match[2]) tokens.push({ id: match[2] });
		else if (match[3]) tokens.push({ unknown: match[3] });
		else tokens.push({ op: match[4] });
	}
	return tokens;
}

const BINARY = [
	['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<', '>', '<=', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '%'],
];

/** C `#if`/`#elif` condition to a tree. */
function parseC(text) {
	const tokens = tokenizeC(text);
	let at = 0;
	const isOp = op => tokens[at]?.op === op;
	const expect = op => {
		if (!isOp(op)) throw new ParseError(`Expected '${op}'`);
		at++;
	};
	function conditional() {
		const test = binary(0);
		if (!isOp('?')) return test;
		at++;
		const yes = conditional();
		expect(':');
		return { t: 'cond', test, yes, no: conditional() };
	}
	function binary(level) {
		if (level === BINARY.length) return unary();
		let left = binary(level + 1);
		while (tokens[at]?.op && BINARY[level].includes(tokens[at].op)) {
			const op = tokens[at++].op;
			left = { t: 'bin', op, a: left, b: binary(level + 1) };
		}
		return left;
	}
	function unary() {
		const token = tokens[at];
		if (!token) throw new ParseError('Missing condition');
		if (token.op && '!~-+'.includes(token.op) && token.op.length === 1) {
			at++;
			return { t: 'un', op: token.op, e: unary() };
		}
		at++;
		if (token.op === '(') {
			const inner = conditional();
			expect(')');
			return inner;
		}
		if (token.number !== undefined) return { t: 'num', v: token.number };
		if (token.unknown) return { t: 'unknown', name: token.unknown };
		if (token.id === 'defined') {
			const paren = isOp('(');
			if (paren) at++;
			const name = tokens[at++]?.id;
			if (!name) throw new ParseError('Expected a macro name after defined');
			if (paren) expect(')');
			return { t: 'defined', name };
		}
		if (token.id) return { t: 'id', name: token.id };
		throw new ParseError(`Unexpected '${token.op}'`);
	}
	const tree = conditional();
	if (at !== tokens.length) throw new ParseError('Unexpected text after the condition');
	return tree;
}

const truth = value => (value === undefined ? undefined : value !== 0);

/**
 * Evaluates a C tree to a number or undefined. `env.macro(name)` returns { defined: true|false|undefined, value }
 * where value is a number, or undefined when the macro is defined to something that is not one.
 */
function evaluateC(tree, env, unknowns) {
	const run = node => evaluateC(node, env, unknowns);
	switch (tree.t) {
		case 'num':
			return tree.v;
		case 'unknown':
			unknowns?.add(tree.name);
			return undefined;
		case 'defined': {
			const { defined } = env.macro(tree.name);
			if (defined === undefined) unknowns?.add(tree.name);
			return defined === undefined ? undefined : defined ? 1 : 0;
		}
		case 'id': {
			const { defined, value } = env.macro(tree.name);
			if (defined === false) return 0;
			if (defined === undefined || value === undefined) unknowns?.add(tree.name);
			return defined ? value : undefined;
		}
		case 'un': {
			const value = run(tree.e);
			if (value === undefined) return undefined;
			return tree.op === '!' ? Number(!value) : tree.op === '~' ? ~value : tree.op === '-' ? -value : value;
		}
		case 'cond': {
			const test = truth(run(tree.test));
			if (test === undefined) {
				const yes = run(tree.yes);
				const no = run(tree.no);
				return yes !== undefined && yes === no ? yes : undefined;
			}
			return run(test ? tree.yes : tree.no);
		}
		case 'bin': {
			if (tree.op === '&&' || tree.op === '||') {
				const a = truth(run(tree.a));
				if (tree.op === '&&' && a === false) return 0;
				if (tree.op === '||' && a === true) return 1;
				const b = truth(run(tree.b));
				if (tree.op === '&&') return b === false ? 0 : a && b ? 1 : undefined;
				return b === true ? 1 : a === false && b === false ? 0 : undefined;
			}
			const a = run(tree.a);
			const b = run(tree.b);
			if (a === undefined || b === undefined) return undefined;
			switch (tree.op) {
				case '|': return a | b;
				case '^': return a ^ b;
				case '&': return a & b;
				case '==': return Number(a === b);
				case '!=': return Number(a !== b);
				case '<': return Number(a < b);
				case '>': return Number(a > b);
				case '<=': return Number(a <= b);
				case '>=': return Number(a >= b);
				case '<<': return a << b;
				case '>>': return a >> b;
				case '+': return a + b;
				case '-': return a - b;
				case '*': return a * b;
				case '/': return b === 0 ? undefined : Math.trunc(a / b);
				case '%': return b === 0 ? undefined : a % b;
			}
		}
	}
	return undefined;
}

/** `dialect` 'swift' or 'c': a parsed condition, or { error } for text that does not parse (its branch stays lit). */
function parse(dialect, text) {
	try {
		return { tree: dialect === 'swift' ? parseSwift(text) : parseC(text) };
	} catch (error) {
		if (error instanceof ParseError) return { error: error.message };
		throw error;
	}
}

/** true, false or undefined for a parsed condition. */
function evaluate(dialect, parsed, env, unknowns) {
	if (!parsed.tree) {
		unknowns?.add(parsed.error);
		return undefined;
	}
	return dialect === 'swift' ? evaluateSwift(parsed.tree, env, unknowns) : truth(evaluateC(parsed.tree, env, unknowns));
}

module.exports = { parse, evaluate, parseSwift, parseC, evaluateSwift, evaluateC, ParseError };
