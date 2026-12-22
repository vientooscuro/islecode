'use strict';
// Reads only the parts of a statement the rules need. Anything else parses to { op: 'other' }.

const CLAUSE_END = new Set(['NOT', 'NULL', 'DEFAULT', 'PRIMARY', 'UNIQUE', 'REFERENCES', 'CHECK', 'CONSTRAINT', 'GENERATED', 'COLLATE', 'USING',
	'AFTER', 'FIRST', 'COMMENT', 'AUTO_INCREMENT', 'AUTOINCREMENT', 'AS', 'ON']);

class Cursor {
	constructor(tokens) {
		this.tokens = tokens;
		this.i = 0;
	}
	get done() { return this.i >= this.tokens.length; }
	peek(offset = 0) { return this.tokens[this.i + offset]; }
	next() { return this.tokens[this.i++]; }
	/** Consumes the words when all of them come next. */
	eat(...words) {
		for (let k = 0; k < words.length; k++) if (this.peek(k)?.u !== words[k]) return false;
		this.i += words.length;
		return true;
	}
	punct(v) {
		if (this.peek()?.v !== v || this.peek().t !== 'punct') return false;
		this.i++;
		return true;
	}
	ifExists() { return this.eat('IF', 'NOT', 'EXISTS') || this.eat('IF', 'EXISTS'); }
	/** A possibly qualified name: { key, base, text, start, end }. */
	name() {
		const first = this.peek();
		if (!first || (first.t !== 'word' && first.t !== 'ident')) return undefined;
		const parts = [];
		let end = first.end;
		do {
			const token = this.next();
			if (!token) break;
			parts.push(token);
			end = token.end;
		} while (this.punct('.'));
		const fold = token => token.t === 'ident' ? token.v : token.v.toLowerCase();
		const folded = parts.map(fold);
		if (folded.length > 1 && folded[0] === 'public') folded.shift();
		return { key: folded.join('.'), base: folded[folded.length - 1], start: first.start, end };
	}
	/** Skips a parenthesized group and returns its tokens. */
	group() {
		if (this.peek()?.v !== '(') return undefined;
		const from = ++this.i;
		for (let depth = 1; !this.done; this.i++) {
			const v = this.peek().v;
			if (this.peek().t !== 'punct') continue;
			if (v === '(') depth++;
			else if (v === ')' && !--depth) break;
		}
		const inner = this.tokens.slice(from, this.i);
		// An unclosed group ends with the statement, as while it is being typed.
		this.i = Math.min(this.i + 1, this.tokens.length);
		return inner;
	}
}

/** Splits at the commas that are not inside parentheses. */
function splitList(tokens) {
	const parts = [];
	let part = [];
	let depth = 0;
	for (const token of tokens) {
		if (token.t === 'punct') {
			if (token.v === '(' || token.v === '[') depth++;
			else if (token.v === ')' || token.v === ']') depth--;
			else if (token.v === ',' && !depth) { if (part.length) parts.push(part); part = []; continue; }
		}
		part.push(token);
	}
	if (part.length) parts.push(part);
	return parts;
}

function columnNames(tokens) {
	return splitList(tokens ?? []).map(part => new Cursor(part).name()?.base).filter(Boolean);
}

const SYNONYMS = {
	'character varying': 'varchar', 'character': 'char', 'bpchar': 'char', 'int': 'integer', 'int4': 'integer', 'int8': 'bigint', 'int2': 'smallint',
	'decimal': 'numeric', 'timestamp with time zone': 'timestamptz', 'timestamp without time zone': 'timestamp', 'bool': 'boolean', 'bit varying': 'varbit',
};

/** A column type as written after the column name: { base, args, array, start, end }. */
function typeAt(cursor) {
	const words = [];
	let args = [];
	let array = false;
	const start = cursor.peek()?.start;
	let end = start;
	while (!cursor.done) {
		const token = cursor.peek();
		if (token.v === '(') {
			args = splitList(cursor.group()).map(part => part.map(t => t.v).join('').toLowerCase());
		} else if (token.v === '[') {
			array = true;
			cursor.next();
			while (!cursor.done && cursor.next().v !== ']') { /* the bound */ }
		} else if (token.v === '.' && token.t === 'punct') {
			cursor.next();
			words.pop();
		} else if ((token.t === 'word' || token.t === 'ident') && !CLAUSE_END.has(token.u) && !(token.u === 'CHARACTER' && cursor.peek(1)?.u === 'SET')) {
			if (token.u === 'UNSIGNED' || token.u === 'ARRAY') array ||= token.u === 'ARRAY';
			words.push(token.v.toLowerCase());
			cursor.next();
		} else {
			break;
		}
		end = cursor.tokens[cursor.i - 1].end;
	}
	if (!words.length) return undefined;
	const written = words.join(' ');
	return { base: SYNONYMS[written] ?? written, args, array, start, end };
}

/** The clauses after a column type. */
function columnOptions(cursor, column) {
	while (!cursor.done) {
		const token = cursor.next();
		const u = token.u;
		if (u === 'NOT' && cursor.peek()?.u === 'NULL') { cursor.next(); column.notNull = true; }
		else if (u === 'DEFAULT') {
			const from = cursor.i;
			// The default runs until the next clause, or through one group.
			if (cursor.peek()?.v === '(') cursor.group();
			else cursor.next();
			while (!cursor.done && !CLAUSE_END.has(cursor.peek().u)) {
				if (cursor.peek().v === '(') cursor.group();
				else cursor.next();
			}
			column.default = cursor.tokens.slice(from, cursor.i);
		} else if (u === 'PRIMARY') column.primary = true;
		else if (u === 'UNIQUE') column.unique = true;
		else if (u === 'REFERENCES') column.references = { table: cursor.name(), start: token.start };
		else if (u === 'CHECK') { column.check = { start: token.start }; cursor.group(); }
		else if (u === 'AUTO_INCREMENT') column.autoIncrement = true;
		else if (u === 'GENERATED' || (u === 'AS' && cursor.peek()?.v === '(')) {
			while (!cursor.done && !['STORED', 'VIRTUAL', 'PERSISTENT', 'IDENTITY'].includes(cursor.peek().u)) {
				if (cursor.peek().v === '(') cursor.group();
				else cursor.next();
			}
			const kind = cursor.next()?.u;
			if (kind === 'IDENTITY') column.identity = true;
			else column.generated = kind === 'STORED' || kind === 'PERSISTENT' ? 'stored' : 'virtual';
		}
	}
	return column;
}

function column(cursor) {
	const name = cursor.name();
	if (!name) return undefined;
	return columnOptions(cursor, { name: name.base, type: typeAt(cursor) });
}

const CONSTRAINT_WORDS = new Set(['PRIMARY', 'UNIQUE', 'FOREIGN', 'CHECK', 'EXCLUDE', 'INDEX', 'KEY', 'FULLTEXT', 'SPATIAL', 'CONSTRAINT']);

/** A table constraint or a MySQL index definition, after ADD or inside CREATE TABLE. */
function constraint(cursor) {
	const start = cursor.peek()?.start;
	let name;
	if (cursor.eat('CONSTRAINT') && !CONSTRAINT_WORDS.has(cursor.peek()?.u)) name = cursor.name()?.base;
	const at = cursor.peek()?.start ?? start;
	const word = cursor.next()?.u;
	const result = { name, start: at };
	if (word === 'PRIMARY') { cursor.eat('KEY'); result.type = 'pk'; }
	else if (word === 'UNIQUE') { if (!cursor.eat('KEY')) cursor.eat('INDEX'); result.type = 'unique'; }
	else if (word === 'FOREIGN') { cursor.eat('KEY'); result.type = 'fk'; }
	else if (word === 'CHECK') result.type = 'check';
	else if (word === 'EXCLUDE') result.type = 'exclude';
	else if (word === 'FULLTEXT' || word === 'SPATIAL') { if (!cursor.eat('KEY')) cursor.eat('INDEX'); result.type = 'index'; result.special = word; }
	else result.type = 'index';
	while (!cursor.done) {
		if (cursor.eat('USING', 'INDEX') && cursor.peek()?.u !== 'TABLESPACE') { result.usingIndex = cursor.name()?.base ?? ''; continue; }
		if (cursor.eat('NOT', 'VALID')) { result.notValid = true; continue; }
		if (cursor.eat('REFERENCES')) { result.refTable = cursor.name(); cursor.group(); continue; }
		if (cursor.peek().v === '(') {
			const group = cursor.group();
			if (result.type === 'check') result.check = group;
			result.columns ??= columnNames(group);
			continue;
		}
		const token = cursor.next();
		if (!result.name && result.type !== 'check' && (token.t === 'word' || token.t === 'ident') && cursor.peek()?.v === '(' && token.u !== 'BTREE') result.name = token.v.toLowerCase();
	}
	return result;
}

function alterAction(tokens) {
	const cursor = new Cursor(tokens);
	const action = { kind: 'other', start: tokens[0].start, end: tokens[tokens.length - 1].end };
	const of = (kind, more) => Object.assign(action, { kind }, more);
	if (cursor.eat('ADD')) {
		if (CONSTRAINT_WORDS.has(cursor.peek()?.u)) return of('addConstraint', { constraint: constraint(cursor) });
		cursor.eat('COLUMN');
		cursor.ifExists();
		if (cursor.peek()?.v === '(') {
			const columns = splitList(cursor.group()).map(part => column(new Cursor(part))).filter(Boolean);
			return of('addColumn', { columns });
		}
		const added = column(cursor);
		return added ? of('addColumn', { columns: [added] }) : action;
	}
	if (cursor.eat('ALTER')) {
		if (cursor.eat('CONSTRAINT') || cursor.eat('INDEX')) return action;
		cursor.eat('COLUMN');
		const name = cursor.name();
		if (!name) return action;
		if (cursor.eat('SET', 'NOT', 'NULL')) return of('setNotNull', { column: name.base });
		if (cursor.eat('SET', 'DEFAULT') || cursor.eat('DROP', 'DEFAULT')) return of('setDefault', { column: name.base });
		if (cursor.eat('DROP', 'NOT', 'NULL')) return of('dropNotNull', { column: name.base });
		if (cursor.eat('SET', 'DATA', 'TYPE') || cursor.eat('TYPE')) {
			const type = typeAt(cursor);
			while (cursor.eat('COLLATE')) cursor.name();
			const using = cursor.eat('USING') ? cursor.tokens.slice(cursor.i) : undefined;
			return of('alterType', { column: name.base, type, using });
		}
		return action;
	}
	if (cursor.eat('MODIFY')) {
		cursor.eat('COLUMN');
		const changed = column(cursor);
		return changed ? of('modify', { column: changed.name, definition: changed }) : action;
	}
	if (cursor.eat('CHANGE')) {
		cursor.eat('COLUMN');
		const from = cursor.name();
		const changed = column(cursor);
		return from && changed ? of('modify', { column: from.base, renamed: changed.name !== from.base ? changed.name : undefined, definition: changed }) : action;
	}
	if (cursor.eat('DROP')) {
		if (cursor.eat('CONSTRAINT') || cursor.eat('CHECK')) { cursor.ifExists(); return of('dropConstraint', { name: cursor.name()?.base }); }
		if (cursor.eat('PRIMARY', 'KEY')) return of('dropPrimaryKey');
		if (cursor.eat('FOREIGN', 'KEY')) return of('dropForeignKey');
		if (cursor.eat('INDEX') || cursor.eat('KEY') || cursor.eat('PARTITION') || cursor.eat('DEFAULT')) return action;
		cursor.eat('COLUMN');
		cursor.ifExists();
		const name = cursor.name();
		return name ? of('dropColumn', { column: name.base }) : action;
	}
	if (cursor.eat('RENAME')) {
		if (cursor.eat('TO') || cursor.eat('AS')) return of('renameTable', { to: cursor.name() });
		if (cursor.eat('CONSTRAINT') || cursor.eat('INDEX') || cursor.eat('KEY')) return action;
		cursor.eat('COLUMN');
		const from = cursor.name();
		if (!from) return action;
		if (!cursor.eat('TO')) return of('renameTable', { to: from });
		return of('renameColumn', { column: from.base, to: cursor.name()?.base });
	}
	if (cursor.eat('VALIDATE', 'CONSTRAINT')) return of('validate', { name: cursor.name()?.base });
	if (cursor.eat('CONVERT', 'TO', 'CHARACTER', 'SET') || cursor.eat('CONVERT', 'TO', 'CHARSET')) return of('convertCharset', { charset: cursor.name()?.base });
	if (cursor.eat('ENGINE')) { cursor.punct('='); return of('engine', { engine: cursor.name()?.base }); }
	if (cursor.eat('FORCE')) return of('rebuild');
	if (cursor.eat('ALGORITHM')) { cursor.punct('='); return of('algorithm', { value: cursor.next()?.u }); }
	if (cursor.eat('LOCK')) { cursor.punct('='); return of('lock', { value: cursor.next()?.u }); }
	return action;
}

function createIndex(cursor, unique, special) {
	const concurrently = cursor.eat('CONCURRENTLY');
	const ifNotExists = cursor.ifExists();
	const name = cursor.peek()?.u === 'ON' ? undefined : cursor.name();
	if (!cursor.eat('ON')) return { op: 'other' };
	cursor.eat('ONLY');
	const table = cursor.name();
	if (!table) return { op: 'other' };
	const rest = cursor.tokens.slice(cursor.i);
	const algorithm = rest.findIndex(t => t.u === 'ALGORITHM');
	const lock = rest.findIndex(t => t.u === 'LOCK');
	const value = at => at < 0 ? undefined : (rest[at + 1]?.v === '=' ? rest[at + 2] : rest[at + 1])?.u;
	return { op: 'createIndex', table, name: name?.base, unique, special, concurrently, ifNotExists, algorithm: value(algorithm), lock: value(lock) };
}

function createTable(cursor, temporary) {
	const ifNotExists = cursor.ifExists();
	const table = cursor.name();
	if (!table) return { op: 'other' };
	const result = { op: 'createTable', table, temporary, ifNotExists, columns: [] };
	const body = cursor.peek()?.v === '(' ? cursor.group() : undefined;
	for (const part of splitList(body ?? [])) {
		const inner = new Cursor(part);
		if (CONSTRAINT_WORDS.has(part[0].u) || part[0].u === 'LIKE') continue;
		const added = column(inner);
		if (added) result.columns.push(added);
	}
	return result;
}

function names(cursor) {
	const list = [];
	do {
		cursor.eat('ONLY');
		const name = cursor.name();
		if (name) list.push(name);
		cursor.punct('*');
	} while (cursor.punct(','));
	return list;
}

function write(cursor, op) {
	const table = cursor.name();
	if (!table) return { op: 'other' };
	// The last WHERE at depth zero belongs to this statement, not to a subquery.
	let depth = 0;
	let where;
	let limit = false;
	for (let k = cursor.i; k < cursor.tokens.length; k++) {
		const token = cursor.tokens[k];
		if (token.v === '(' && token.t === 'punct') depth++;
		else if (token.v === ')' && token.t === 'punct') depth--;
		else if (token.u === 'LIMIT') limit = true;
		else if (!depth && token.u === 'WHERE') where = cursor.tokens.slice(k + 1);
		else if (!depth && token.u === 'RETURNING') break;
	}
	return { op, table, where, limit };
}

function parse({ tokens }) {
	const cursor = new Cursor(tokens);
	const first = cursor.next()?.u;
	switch (first) {
		case 'CREATE': {
			cursor.eat('OR', 'REPLACE');
			const temporary = cursor.eat('TEMPORARY') || cursor.eat('TEMP') || cursor.eat('GLOBAL', 'TEMPORARY') || cursor.eat('LOCAL', 'TEMP');
			cursor.eat('UNLOGGED');
			if (cursor.eat('TABLE')) return createTable(cursor, temporary);
			if (cursor.eat('MATERIALIZED', 'VIEW')) { cursor.ifExists(); return { op: 'createTable', table: cursor.name(), columns: [], view: true }; }
			if (cursor.eat('UNIQUE', 'INDEX')) return createIndex(cursor, true);
			if (cursor.eat('INDEX')) return createIndex(cursor, false);
			if (cursor.eat('FULLTEXT', 'INDEX')) return createIndex(cursor, false, 'FULLTEXT');
			if (cursor.eat('SPATIAL', 'INDEX')) return createIndex(cursor, false, 'SPATIAL');
			return { op: 'other', ddl: true };
		}
		case 'ALTER': {
			if (cursor.eat('TYPE')) {
				const type = cursor.name();
				if (cursor.eat('ADD', 'VALUE')) {
					cursor.ifExists();
					return { op: 'addEnumValue', type, value: cursor.next()?.v };
				}
				return { op: 'other', ddl: true };
			}
			cursor.eat('ONLINE');
			cursor.eat('IGNORE');
			if (!cursor.eat('TABLE')) return { op: 'other', ddl: true };
			cursor.ifExists();
			cursor.eat('ONLY');
			const table = cursor.name();
			cursor.punct('*');
			if (!table) return { op: 'other', ddl: true };
			return { op: 'alterTable', table, actions: splitList(cursor.tokens.slice(cursor.i)).map(alterAction) };
		}
		case 'DROP': {
			if (cursor.eat('TABLE') || cursor.eat('TEMPORARY', 'TABLE')) { cursor.ifExists(); return { op: 'dropTable', tables: names(cursor) }; }
			if (cursor.eat('INDEX')) {
				const concurrently = cursor.eat('CONCURRENTLY');
				cursor.ifExists();
				const name = cursor.name();
				return { op: 'dropIndex', name: name?.base, concurrently, table: cursor.eat('ON') ? cursor.name() : undefined };
			}
			if (cursor.eat('SCHEMA') || cursor.eat('DATABASE')) { cursor.ifExists(); return { op: 'dropSchema', name: cursor.name() }; }
			return { op: 'other', ddl: true };
		}
		case 'RENAME': {
			if (!cursor.eat('TABLE')) return { op: 'other', ddl: true };
			const pairs = [];
			do {
				const from = cursor.name();
				cursor.eat('TO');
				if (from) pairs.push({ from, to: cursor.name() });
			} while (cursor.punct(','));
			return { op: 'renameTables', pairs };
		}
		case 'TRUNCATE':
			cursor.eat('TABLE');
			return { op: 'truncate', tables: names(cursor) };
		case 'VACUUM': {
			const options = cursor.peek()?.v === '(' ? cursor.group() : [];
			const full = options.some(t => t.u === 'FULL') || cursor.eat('FULL');
			while (cursor.eat('FREEZE') || cursor.eat('VERBOSE') || cursor.eat('ANALYZE')) { /* flags */ }
			return { op: 'vacuum', full, table: cursor.name() };
		}
		case 'CLUSTER': {
			cursor.eat('VERBOSE');
			return { op: 'cluster', table: cursor.name() };
		}
		case 'REINDEX': {
			if (cursor.peek()?.v === '(') cursor.group();
			const kind = cursor.next()?.u;
			const concurrently = cursor.eat('CONCURRENTLY') || tokens.some(t => t.u === 'CONCURRENTLY');
			return { op: 'reindex', kind, concurrently, table: cursor.name() };
		}
		case 'REFRESH': {
			if (!cursor.eat('MATERIALIZED', 'VIEW')) return { op: 'other' };
			const concurrently = cursor.eat('CONCURRENTLY');
			const table = cursor.name();
			return { op: 'refresh', table, concurrently, noData: tokens.at(-1)?.u === 'DATA' && tokens.at(-2)?.u === 'NO' };
		}
		case 'UPDATE':
			cursor.eat('LOW_PRIORITY');
			cursor.eat('IGNORE');
			cursor.eat('ONLY');
			return write(cursor, 'update');
		case 'DELETE':
			cursor.eat('LOW_PRIORITY');
			cursor.eat('IGNORE');
			cursor.eat('FROM');
			cursor.eat('ONLY');
			return write(cursor, 'delete');
		case 'WITH': {
			let depth = 0;
			for (let k = 1; k < tokens.length; k++) {
				const { v, u } = tokens[k];
				if (v === '(') depth++;
				else if (v === ')') depth--;
				else if (!depth && (u === 'UPDATE' || u === 'DELETE')) return parse({ tokens: tokens.slice(k) });
				else if (!depth && (u === 'SELECT' || u === 'INSERT')) break;
			}
			return { op: 'other' };
		}
		case 'INSERT':
		case 'REPLACE':
			cursor.eat('IGNORE');
			cursor.eat('INTO');
			return { op: 'insert', table: cursor.name() };
		case 'SET': {
			cursor.eat('SESSION');
			cursor.eat('LOCAL');
			cursor.eat('GLOBAL');
			const name = cursor.next();
			if (!name) return { op: 'other' };
			if (!cursor.punct('=')) cursor.eat('TO');
			return { op: 'set', name: name.v.toLowerCase().replace(/^@+/, ''), value: cursor.peek()?.v };
		}
		case 'SELECT': {
			const at = tokens.findIndex(t => t.v.toLowerCase() === 'set_config');
			return at >= 0 && tokens[at + 2]?.v.toLowerCase() === 'lock_timeout' ? { op: 'set', name: 'lock_timeout', value: tokens[at + 4]?.v } : { op: 'other' };
		}
		case 'BEGIN':
		case 'START':
			return tokens.length <= 3 ? { op: 'begin' } : { op: 'other' };
		case 'COMMIT':
			return { op: 'commit' };
		case 'ROLLBACK':
		case 'END':
			return tokens.length <= 2 ? { op: 'commit' } : { op: 'other' };
		case 'DO':
			return { op: 'do', body: tokens.find(t => t.t === 'body') };
		default:
			return { op: 'other' };
	}
}

module.exports = { parse, splitList, Cursor };
