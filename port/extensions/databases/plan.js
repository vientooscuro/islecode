'use strict';

// What a plan may say to an agent. A planner reads rows too: MySQL and MariaDB take the values of a table with one
// matching row into the conditions, and PostgreSQL the result of a function it calls while it plans. So a literal in
// a condition can come from a row, and every one becomes `?`. The keys of `structure` hold names and measures of the
// planner and stay, those of `expressions` keep their form. Any other text becomes `?` as a whole: a foreign table has
// keys of its own with a path, a command or the query it sends.

const { namesIn } = require('./readonly');

const structure = {
	postgres: new Set(['Node Type', 'Parent Relationship', 'Subplan Name', 'Relation Name', 'Schema', 'Alias', 'Index Name', 'CTE Name', 'Function Name',
		'Scan Direction', 'Join Type', 'Strategy', 'Partial Mode', 'Command', 'Operation', 'Cache Mode']),
	mysql: new Set(['table_name', 'schema_name', 'index_name', 'alias', 'access_type', 'possible_keys', 'key', 'used_key_parts', 'key_length', 'ref',
		'used_columns', 'partitions', 'filtered', 'query_cost', 'read_cost', 'eval_cost', 'prefix_cost', 'sort_cost', 'data_read_per_join',
		'using_join_buffer', 'using_index_for_group_by', 'buffer_type', 'buffer_size', 'join_type', 'join_algorithm', 'message', 'select_type']),
};
const expressions = {
	postgres: new Set(['Filter', 'Index Cond', 'Recheck Cond', 'Hash Cond', 'Merge Cond', 'Join Filter', 'One-Time Filter', 'Order By', 'Sort Key',
		'Presorted Key', 'Group Key', 'Cache Key', 'Output', 'Function Call', 'Table Function Call', 'TID Cond']),
	mysql: new Set(['attached_condition', 'index_condition', 'pushed_condition', 'pushed_index_condition', 'having_condition', 'condition', 'join_condition',
		'hash_condition', 'extra_condition', 'lookup_condition', 'lookup_references', 'ranges', 'sort_key', 'sort_fields', 'operation']),
};
// Those of the structure that name what a condition can name.
const names = new Set(['table_name', 'schema_name', 'index_name', 'alias', 'possible_keys', 'key', 'used_key_parts', 'ref', 'used_columns']);

const words = new Set(('and or xor not is null true false in like rlike regexp escape between case when then else end exists any all some distinct as asc desc ' +
	'interval div mod binary collate using cast convert char signed unsigned date time datetime timestamp year month day hour minute second decimal json ' +
	'if ifnull nullif coalesce isnull concat lower upper lcase ucase trim length char_length substr substring left right abs round floor ceiling now curdate ' +
	'count sum min max avg group_concat over partition by order rows range ' +
	'cache in_optimizer exists primary_index_lookup index_lookup materialize auto_key0 expr_cache temporary table trigcond is_not_null_compl subquery select ' +
	'scan on index lookup filter nested loop inner outer join semijoin antijoin hash sort limit aggregate single row covering from const').split(' '));

// PostgreSQL escapes what it prints, so a name is told from a literal by its form.
const postgresToken = /[eE]'(?:[^'\\]|\\[^]|'')*'|[bBxX]?'(?:[^']|'')*'|'[^]*$|("(?:[^"]|"")*"|(?:InitPlan|SubPlan) \d+|\$\d+|[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)|\.?\d[\w.]*(?:(?<=[eE])[+-]\d+)?/g;
const postgres = text => text.replace(postgresToken, (_, name) => name ?? '?');

// MySQL puts the value of a row between quotes as it is, so `'O'Brien'` ends early and the rest looks like code.
// Only words that the agent or the plan's own names have already said stay.
const mysqlToken = /'(?:[^'\\]|\\[^]|'')*'|"(?:[^"\\]|\\[^]|"")*"|['"][^]*$|`((?:[^`]|``)*)`|([A-Za-z_$][\w$]*)|[\s(),.=<>!+*/%&|^~-]|[^]/g;
const mysql = (text, known) => text.replace(mysqlToken, (token, quoted, word) => {
	const name = quoted ?? word;
	if (name !== undefined) return known.has(name.toLowerCase()) || (word && words.has(word.toLowerCase())) ? token : '?';
	return /^[\s(),.=<>!+*/%&|^~-]$/.test(token) ? token : '?';
}).replace(/\?(?:[\s.,-]*\?)+/g, '?');

function redacted(plan, engine, query) {
	const pg = engine === 'postgres' || engine === 'ozma';
	const family = pg ? 'postgres' : 'mysql', kept = structure[family], formed = expressions[family];
	const known = pg ? undefined : namesIn(query, engine);
	const each = (value, key, visit) => {
		if (Array.isArray(value)) return value.map(item => each(item, key, visit));
		if (!value || typeof value !== 'object') return visit(value, key);
		// PostgreSQL says of each step what it does not do, which is most of a plan's text.
		return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== false).map(([key, child]) => [key, each(child, key, visit)]));
	};
	if (known) {
		each(plan, '', (value, key) => {
			if (names.has(key) && typeof value === 'string') for (const name of value.split('.')) known.add(name.toLowerCase());
		});
	}
	return each(plan, '', (value, key) => typeof value !== 'string' || kept.has(key) ? value
		: !formed.has(key) ? '?' : pg ? postgres(value) : mysql(value, known));
}

// SQLite prints `?` for the values itself. This is for what a virtual table says of its own.
const redactedStep = detail => detail.replace(/(VIRTUAL TABLE INDEX -?\d+:)[^]*$/, '$1').replace(/'(?:[^']|'')*'?/g, '?');

module.exports = { redacted, redactedStep, redactedIndex: postgres };
