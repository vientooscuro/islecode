'use strict';

// The first of two read-only gates for agent queries. The second is the database itself:
// a read-only transaction or connection. A doubtful statement is refused.

const reads = new Set(['select', 'with', 'values', 'table', 'show', 'describe', 'desc', 'explain']);
const writes = new Set(['insert', 'update', 'delete', 'replace', 'merge', 'create', 'execute', 'declare', 'refresh', 'for']);
const locks = new Set(['update', 'share', 'no', 'key']);
const explainOptions = new Set(['analyze', 'analyse', 'verbose', 'costs', 'settings', 'generic_plan', 'buffers', 'wal', 'timing', 'summary', 'memory', 'serialize', 'format']);
// Functions with effects that a read-only transaction does not stop, or that read server files.
const functions = new Set(['dblink', 'dblink_exec', 'dblink_open', 'dblink_connect', 'dblink_connect_u', 'dblink_send_query',
	'lo_import', 'lo_export', 'lo_unlink', 'pg_read_file', 'pg_read_binary_file', 'pg_terminate_backend', 'pg_cancel_backend',
	'pg_reload_conf', 'set_config', 'load_file', 'load_extension']);

const space = /[ \t\n\r\f\v]+/y;
const word = /[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*/y;
const number = /[0-9][A-Za-z0-9_.]*/y;
const dollar = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y;

function match(pattern, text, at) {
	pattern.lastIndex = at;
	return pattern.exec(text)?.[0];
}

const refuse = message => { throw Error(message); };
const unfinished = () => refuse('The statement has an unfinished quote or comment.');

function tokenize(text, engine) {
	const pg = engine === 'postgres', mysql = engine === 'mysql' || engine === 'mariadb', sqlite = engine === 'sqlite';
	const tokens = [];
	let i = 0;
	// Returns the index after the closing quote. A doubled quote stays inside.
	const quoted = (from, close, escapes) => {
		for (let at = from + 1; at < text.length; at++) {
			if (escapes && text[at] === '\\') at++;
			else if (text[at] === close) {
				if (text[at + 1] !== close) return at + 1;
				at++;
			}
		}
		unfinished();
	};
	const push = (type, value) => tokens.push({ type, value });
	while (i < text.length) {
		const c = text[i];
		let found;
		if ((found = match(space, text, i))) i += found.length;
		// MySQL reads two dashes as a comment only before a space or a control character.
		else if ((c === '-' && text[i + 1] === '-' && (!mysql || !(text[i + 2] > ' '))) || (mysql && c === '#')) {
			while (i < text.length && text[i] !== '\n' && !(pg && text[i] === '\r')) i++;
		} else if (c === '/' && text[i + 1] === '*') {
			if (mysql && (text[i + 2] === '!' || (text[i + 2] === 'M' && text[i + 3] === '!'))) refuse('Executable comments are not allowed.');
			let depth = 1;
			for (i += 2; depth; i++) {
				if (i >= text.length) unfinished();
				if (text[i] === '*' && text[i + 1] === '/') depth--, i++;
				else if (pg && text[i] === '/' && text[i + 1] === '*') depth++, i++;
			}
		} else if (c === '\'' || c === '"' || (c === '`' && (mysql || sqlite))) {
			const end = quoted(i, c, mysql && c !== '`');
			push('quoted', c === '\'' ? undefined : text.slice(i + 1, end - 1).toLowerCase());
			i = end;
		} else if (c === '[' && sqlite) {
			const end = text.indexOf(']', i + 1);
			if (end < 0) unfinished();
			push('quoted', text.slice(i + 1, end).toLowerCase());
			i = end + 1;
		} else if (pg && (found = match(dollar, text, i))) {
			const end = text.indexOf(found, i + found.length);
			if (end < 0) unfinished();
			push('quoted');
			i = end + found.length;
		} else if ((found = match(word, text, i))) {
			i += found.length;
			if (pg && (found === 'e' || found === 'E') && text[i] === '\'') {
				i = quoted(i, '\'', true);
				push('quoted');
			} else push('word', found.toLowerCase());
		} else if ((found = match(number, text, i))) {
			push('number');
			i += found.length;
		} else {
			push('punct', c);
			i++;
		}
	}
	return tokens;
}

const is = (token, type, value) => token?.type === type && token.value === value;
const punct = (token, value) => is(token, 'punct', value);

// The index after the parenthesis or brace that closes the one at `from`.
function skipGroup(tokens, from, open, close) {
	let depth = 0, at = from;
	do {
		if (punct(tokens[at], open)) depth++;
		else if (punct(tokens[at], close)) depth--;
		at++;
	} while (depth && at < tokens.length);
	return at;
}

function checkExplain(tokens, at, engine) {
	let analyze = false;
	if (punct(tokens[at], '(') && explainOptions.has(tokens[at + 1]?.value)) {
		const end = skipGroup(tokens, at, '(', ')');
		analyze = tokens.slice(at, end).some(t => t.value === 'analyze' || t.value === 'analyse');
		at = end;
	}
	for (;;) {
		const value = tokens[at]?.value;
		if (value === 'analyze' || value === 'analyse') analyze = true;
		else if (value === 'format' && punct(tokens[at + 1], '=')) at += 2;
		else if (!['verbose', 'query', 'plan', 'extended', 'partitions'].includes(value)) break;
		at++;
	}
	const next = tokens[at];
	if (punct(next, '(') || ['select', 'with', 'values', 'table'].includes(next?.value)) return;
	// MySQL: DESCRIBE and EXPLAIN also take a table name.
	if (engine !== 'postgres' && !analyze && next && !writes.has(next.value)) return;
	refuse('Only a read query can be explained.');
}

function checkStatement(text, engine) {
	if (typeof text !== 'string' || text.includes('\0')) refuse('Enter a query.');
	let tokens = tokenize(text, engine);
	const end = tokens.findIndex(t => punct(t, ';'));
	if (end >= 0) {
		if (!tokens.slice(end).every(t => punct(t, ';'))) refuse('Run one statement at a time.');
		tokens = tokens.slice(0, end);
	}
	let at = 0;
	if (engine === 'ozma' && punct(tokens[0], '{')) {
		at = skipGroup(tokens, 0, '{', '}');
		if (punct(tokens[at], ':')) at++;
	}
	while (punct(tokens[at], '(')) at++;
	const first = tokens[at];
	if (!first) refuse('Enter a query.');
	// FunQL has no statement that writes: a SELECT is all the server's query endpoint takes.
	if (engine === 'ozma') {
		if (first.value !== 'select' && first.value !== 'with') refuse('Only a SELECT query is allowed.');
		return;
	}
	if (first.type !== 'word' || !reads.has(first.value)) refuse('Only a read query is allowed.');
	if (first.value === 'explain' || first.value === 'describe' || first.value === 'desc') checkExplain(tokens, at + 1, engine);
	tokens.forEach((token, i) => {
		const { type, value } = token, previous = tokens[i - 1], next = tokens[i + 1];
		if (punct(next, '(') && functions.has(value)) refuse('The function ' + value + ' is not allowed.');
		if (type !== 'word') return;
		if (value === 'into') refuse('SELECT INTO is not allowed.');
		if ((value === 'for' && locks.has(next?.value)) || (value === 'lock' && next?.value === 'in')) refuse('Row locks are not allowed.');
		// A write inside or after a WITH list. replace() and insert() are also string functions.
		if ((value === 'insert' || value === 'update' || value === 'delete' || value === 'replace' || value === 'merge')
			&& (punct(previous, '(') || punct(previous, ')')) && !(punct(next, '(') && (value === 'replace' || value === 'insert'))) {
			refuse('Data-modifying statements are not allowed.');
		}
	});
}

// MongoDB runs only find(). These operators execute JavaScript on the server.
function checkFilter(value) {
	if (!value || typeof value !== 'object') return;
	for (const [key, child] of Object.entries(value)) {
		if (key === '$where' || key === '$function' || key === '$accumulator') refuse('The operator ' + key + ' is not allowed.');
		checkFilter(child);
	}
}

// The same gate for any query text, MongoDB's EJSON filter included. Returns the refusal, if any.
function refusal(text, engine) {
	try {
		if (engine !== 'mongodb') return checkStatement(text, engine);
		let filter;
		try { filter = JSON.parse(text); } catch {}
		if (!filter || typeof filter !== 'object' || Array.isArray(filter)) refuse('Expected a JSON object.');
		checkFilter(filter);
	} catch (error) {
		return error.message;
	}
}

module.exports = { checkStatement, checkFilter, refusal };
